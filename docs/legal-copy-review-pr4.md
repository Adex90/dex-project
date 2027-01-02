# Legal copy review — PR 4

For Legal and Compliance.

**Status: proposed copy, NOT legally approved.** This copy is merged as a proposal. It remains pending external Legal and Compliance review before any live real-money flag is enabled, or `/privacidad` and `/terminos` are published.

## Spanish that the tables below do not list

Review these in the source as well: `frontend/src/lib/i18n/fx.ts` (currency card and converter), `public.ts` (public pages), `security.ts` (data rights and account security) and `shell.ts` (idle session, account context). The open items are tracked in the [pre-launch legal, compliance and tax checklist](https://github.com/Adex90/dex-project/issues/161).

Of the 245 locked messages that were English only on `main`, 241 now have a proposed es-MX reading and 4 stay in English. 13 variants shown with the optional modules off are translated too. The English is unchanged.

## Points to decide

| Topic | What changed |
| --- | --- |
| ≈ USD removed | The vault no longer shows an approximate value in dollars beside the peso balance. |
| ZK → Raíz de Merkle | What was labelled “ZK” is named for what it is: a Merkle root. No zero-knowledge proof exists. |
| SC-POR-v1:lingotes | The literal stays untouched in the hash instructions (`reserve.to_check_it_yourself_write_sc`): it is an input of the hash. Serialization in `docs/proof-of-reserve.md`. |
| Statement hash | The statement's verification text (backend `plantillas.rs`) describes its own serialization; review the Spanish wording with `docs/proof-of-reserve.md`. |
| “invertir” | Used where the fixed-term and market modules are on; the variants shown with them off (`routeA`) do not promise investing. |
| “acciones listadas” | Markets copy of a module that is off by default; shown only if something is still held. |
| A plazo / Mutuum | `accept.contract_mutuum`, `dashboard.allocation.sofom_contracts`, `taxes.fixed_term_interest_the_sofom_withholds`: module off by default. |
| SOVEREIGN VAULT / CUSTODY VAULT & TREASURY | Now “Bóveda Soberana” (`dashboard.balance.name`) and “Bóveda de Custodia Patrimonial y Tesorería” (brand, PDF header, landing). Emails still carry the English descriptor beside the Spanish one: they are not translated in this change. |
| Public legal pages | `/privacidad`, `/terminos`, `/ayuda`, `/reserva`, `/estado` (keys under `public.*`): new text, not a translation, so it is not in the table below. Review it on the pages. |
| Restricted-account wording | `error.CUENTA_CONGELADA` reads “no está disponible para esta operación”, not “congelada”: a client message must not reveal a compliance hold. |
| Anti-money-laundering wording | “las reglas para prevenir operaciones con recursos de procedencia ilícita” replaces “contra el lavado de dinero” in client messages, for the same reason. |
| Changed after review of the screens | `dashboard.kyc.balances` gains a variant without “contratos vencidos” for when that module is off; `documents.still_open_body` now says “Tu estado de cuenta”; `taxes.computed_at` no longer repeats “CDMX”. |
| Currency card and converter | Spanish added for the `fx.*` keys (`frontend/src/lib/i18n/fx.ts`). The module is off unless an operator builds it in. `fx.spread_cost` now reads “Diferencial y redondeo vs. tipo medio” (it read “Costo del diferencial vs. tipo medio”). Please review that label together with `fx.how_it_is_charged`, which now says that the sub-cent remainder is not returned: see the next section. |
| New wording without an English original | `security.data.*` (ARCO rights and closing the account by mail), `security.only_second_factor`, `shell.idle.*`, `shell.context.*`. |

## Converter: what the spread and rounding figure contains

Review the label “Diferencial y redondeo vs. tipo medio” (preview and receipt) together with the sentence under the preview: “Lo que compras se redondea hacia abajo al centavo; el sobrante menor a un centavo no se devuelve. Además del diferencial (la distancia entre el tipo medio y el que obtienes) y ese redondeo, no hay otros cargos ni comisiones.”

Example: $1,000.00 MXN to dollars, mid 18.4500, rate applied 18.5054 (the 0.30% spread, rounded up to four decimals).

| Part | MXN |
| --- | --- |
| Spread at the rate applied | ~2.9937 (~2.9910 at the unrounded rate, 18.50535) |
| Rounding down to the cent: 54.0383 USD becomes $54.03 USD, and the difference is valued at the mid | ~0.1528 |
| Shown to the client | $3.1465 MXN, 0.3147% of the pesos paid |

The client pays the full $1,000.00 MXN. $54.03 USD at 18.5054 is $999.8468 MXN, so about $0.1532 MXN buys nothing and is not returned. The remainder is always less than one cent of the currency received.

## Kept in English on purpose

Shown with `lang="en"`: the sworn statements of Form W-8BEN, as they are signed.

- `taxes.i_am_the_individual_who_is`: “I am the individual who is the beneficial owner of the income this form relates to.”
- `taxes.i_am_not_a_u_s`: “I am not a U.S. person: neither a citizen nor a resident of the United States for tax purposes.”
- `taxes.i_am_a_resident_of_mexico`: “I am a resident of Mexico within the meaning of the income tax treaty between the United States and Mexico.”
- `taxes.under_penalties_of_perjury_i_declare`: “Under penalties of perjury, I declare that I have examined the information on this form and to the best of my knowledge and belief it is true, correct, and complete.”

## Proposed translations

### accept (5)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `accept.contract_ifpe` | Electronic payment funds account | Cuenta de fondos de pago electrónico |
| `accept.contract_gold_trust` | Gold custody trust | Fideicomiso de custodia de oro |
| `accept.contract_brokerage` | Securities brokerage | Intermediación de valores |
| `accept.contract_mutuum` | Mutuum with the credit division | Mutuo con la división de crédito |
| `accept.contract_privacy` | Privacy notice | Aviso de privacidad |

### account (17)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `account.vault.eyebrow` | IFPE · Sight vault | IFPE · Bóveda a la vista |
| `account.vault.title` | Vault balance | Saldo de la bóveda |
| `account.vault.backed` | 100% Fully Backed in Custody | 100% respaldado en custodia |
| `account.vault.matched` | Matched 1:1 by cash in custody | Respaldado 1:1 con efectivo en custodia |
| `account.vault.clients` | All clients' deposits | Depósitos de todos los clientes |
| `account.vault.unlock` | Deposits unlock once your identity is verified. | Los depósitos se habilitan cuando se verifique tu identidad. |
| `account.vault.disabled` | Simulated deposits are disabled on this server (MODO_DEMO=false). Fund your account by SPEI to your CLABE. | Los depósitos simulados están desactivados en este servidor (MODO_DEMO=false). Fondea tu cuenta por SPEI a tu CLABE. |
| `account.vault.deposit` | Deposit | Depositar |
| `account.vault.rises` | The cash in custody rises by the same amount, in the same transaction. | El efectivo en custodia sube en la misma cantidad, en la misma operación. |
| `account.ledger.deposit` | Deposit | Depósito |
| `account.ledger.empty` | No movements yet. Fund your vault to get started. | Aún no hay movimientos. Deposita en tu bóveda para empezar. |
| `account.ledger.mirror` | Mirror entry (SOFOM ledger) | Asiento espejo (libro de la SOFOM) |
| `account.ledger.custody_moved` | Custody account moved | Cuenta de custodia que se movió |
| `account.drawer.leaves` | It leaves your available cash now and shows as processing until the SPEI network settles it. If the bank returns it, it comes back to your vault. | Sale ahora de tu efectivo disponible y aparece como en proceso hasta que la red SPEI la liquide. Si el banco la devuelve, regresa a tu bóveda. |
| `account.drawer.find` | Your bank can find it with the tracking key. If it is returned, the money comes back to your vault. | Tu banco puede localizarla con la clave de rastreo. Si se devuelve, el dinero regresa a tu bóveda. |
| `account.drawer.came_back` | {amount} came back to your vault. | {amount} regresaron a tu bóveda. |
| `account.vault.custody_cash` | Cash in custody | Efectivo en custodia |

### agreements (17)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `agreements.account.title` | Account and custody agreement | Contrato de cuenta y custodia |
| `agreements.account.accept` | I accept the account and custody agreement with Synthetic Capital, S.A.P.I. de C.V. | Acepto el contrato de cuenta y custodia con Synthetic Capital, S.A.P.I. de C.V. |
| `agreements.account.point1` | Your vault is an electronic payment funds account (IFPE) held with Synthetic Capital, S.A.P.I. de C.V. | Tu bóveda es una cuenta de fondos de pago electrónico (IFPE) en Synthetic Capital, S.A.P.I. de C.V. |
| `agreements.account.point2` | Every peso is held 1:1 in custody and never lent. You can check the reserve at any time (Proof of Reserve). | Cada peso se resguarda 1:1 en custodia y nunca se presta. Puedes revisar la reserva en cualquier momento (Prueba de reserva). |
| `agreements.account.point3` | E-money balances earn no interest. Investing is a separate contract you choose each time. | Los saldos de dinero electrónico no generan intereses. Invertir es un contrato aparte que tú eliges cada vez. |
| `agreements.account.point4` | Withdrawals go only to bank accounts in your own name, by SPEI. | Los retiros van solo a cuentas bancarias a tu nombre, por SPEI. |
| `agreements.account.point5` | Statements and notices reach you electronically, in the app. | Los estados de cuenta y avisos te llegan de forma electrónica, en la app. |
| `agreements.privacy.title` | Privacy notice | Aviso de privacidad |
| `agreements.privacy.accept` | I have read the privacy notice | He leído el aviso de privacidad |
| `agreements.privacy.point1` | Your identity details, the photos of your ID and the frames of your liveness check are used only to verify who you are and to meet Mexico's financial regulation. | Tus datos de identidad, las fotos de tu identificación y las imágenes de tu prueba de vida se usan solo para comprobar quién eres y cumplir la regulación financiera de México. |
| `agreements.privacy.point2` | The law requires us to keep identification records for at least 10 years after the relationship ends. | La ley nos obliga a conservar los registros de identificación al menos 10 años después de que termine la relación. |
| `agreements.privacy.point3` | You can exercise your ARCO rights (access, rectification, cancellation and opposition) at any time. | Puedes ejercer tus derechos ARCO (acceso, rectificación, cancelación y oposición) en cualquier momento. |
| `agreements.statement.title` | Sworn statement | Declaración bajo protesta |
| `agreements.statement.accept` | I declare, under oath, that this information is true and that I act on my own behalf | Declaro, bajo protesta de decir verdad, que esta información es cierta y que actúo por cuenta propia |
| `agreements.statement.point1` | The details and documents you provided are true and are your own. | Los datos y documentos que proporcionaste son verdaderos y son tuyos. |
| `agreements.statement.point2` | You act on your own behalf: the money in this account is yours, not anyone else's. | Actúas por cuenta propia: el dinero de esta cuenta es tuyo y de nadie más. |
| `agreements.statement.point3` | You will tell us if any of it changes. | Nos avisarás si algo de esto cambia. |

### aml (10)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `aml.vault_ifpe` | Vault (IFPE) | Bóveda (IFPE) |
| `aml.no_vault_account` | No vault account. | No hay cuenta de bóveda. |
| `aml.fixed_term_sofom` | Fixed term (SOFOM) | Plazo fijo (SOFOM) |
| `aml.fixed_term_and_credit` | Fixed term and credit | Plazo fijo y crédito |
| `aml.no_fixed_term_contracts_or_credits` | No fixed-term contracts or credits. | No hay contratos a plazo fijo ni créditos. |
| `aml.credit` | Credit #{folio} | Crédito #{folio} |
| `aml.demo_deposit` | Demo deposit | Depósito de demostración |
| `aml.credit_disbursement` | Credit disbursement | Disposición de crédito |
| `aml.credit_repayment` | Credit repayment | Pago de crédito |
| `aml.credit_sofom` | Credit (SOFOM) | Crédito (SOFOM) |

### auth (6)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `auth.login.access` | Access your vault and fixed-term contracts. | Entra a tu bóveda y a tus contratos a plazo fijo. |
| `auth.login.access (routeA)` | Access your vault. | Entra a tu bóveda. |
| `auth.register.intro_company` | Your company gets a vault account with its own CLABE right away. Next, file its record (acta constitutiva, folio mercantil and legal representative): deposits, transfers and investments unlock once our KYC desk verifies it. | Tu empresa obtiene de inmediato una cuenta de bóveda con su propia CLABE. Después presenta su expediente (acta constitutiva, folio mercantil y representante legal): los depósitos, las transferencias y las inversiones se habilitan cuando nuestra mesa de KYC lo verifique. |
| `auth.register.intro_company (routeA)` | Your company gets a vault account with its own CLABE right away. Next, file its record (acta constitutiva, folio mercantil and legal representative): deposits and transfers unlock once our KYC desk verifies it. | Tu empresa obtiene de inmediato una cuenta de bóveda con su propia CLABE. Después presenta su expediente (acta constitutiva, folio mercantil y representante legal): los depósitos y las transferencias se habilitan cuando nuestra mesa de KYC lo verifique. |
| `auth.register.intro_person` | You get a vault account with its own CLABE right away. Next, verify your identity to unlock deposits, transfers and investments. | Obtienes de inmediato una cuenta de bóveda con tu propia CLABE. Después verifica tu identidad para habilitar depósitos, transferencias e inversiones. |
| `auth.register.intro_person (routeA)` | You get a vault account with its own CLABE right away. Next, verify your identity to unlock deposits and transfers. | Obtienes de inmediato una cuenta de bóveda con tu propia CLABE. Después verifica tu identidad para habilitar depósitos y transferencias. |

### dashboard (33)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `dashboard.kyc.deposits` | Deposits | Depósitos |
| `dashboard.kyc.regulatory` | Mexican anti-money-laundering rules require us to identify our clients before moving their money. | Las reglas mexicanas para prevenir operaciones con recursos de procedencia ilícita nos obligan a identificar a nuestros clientes antes de mover su dinero. |
| `dashboard.kyc.company_body` | Deposits, transfers and fixed-term investments are locked until our KYC desk verifies your company's record. {reason} File it online: the acta constitutiva, the folio mercantil and your legal representative, who accepts from their own account. | Los depósitos, las transferencias y las inversiones a plazo fijo están bloqueados hasta que nuestra mesa de KYC verifique el expediente de tu empresa. {reason} Preséntalo en línea: el acta constitutiva, el folio mercantil y tu representante legal, quien acepta desde su propia cuenta. |
| `dashboard.kyc.company_body (routeA)` | Deposits and transfers are locked until our KYC desk verifies your company's record. {reason} File it online: the acta constitutiva, the folio mercantil and your legal representative, who accepts from their own account. | Los depósitos y las transferencias están bloqueados hasta que nuestra mesa de KYC verifique el expediente de tu empresa. {reason} Preséntalo en línea: el acta constitutiva, el folio mercantil y tu representante legal, quien acepta desde su propia cuenta. |
| `dashboard.kyc.person_body` | Deposits, transfers and fixed-term investments are locked until your identity verification is complete. {reason} It takes a few minutes: your personal details, both sides of your INE voting credential and a short selfie. | Los depósitos, las transferencias y las inversiones a plazo fijo están bloqueados hasta que termine la verificación de tu identidad. {reason} Toma unos minutos: tus datos personales, ambos lados de tu credencial para votar (INE) y una selfie breve. |
| `dashboard.kyc.person_body (routeA)` | Deposits and transfers are locked until your identity verification is complete. {reason} It takes a few minutes: your personal details, both sides of your INE voting credential and a short selfie. | Los depósitos y las transferencias están bloqueados hasta que termine la verificación de tu identidad. {reason} Toma unos minutos: tus datos personales, ambos lados de tu credencial para votar (INE) y una selfie breve. |
| `dashboard.kyc.review_body` | We received your documents and are checking them. Deposits, transfers and fixed-term investments unlock as soon as your identity is verified; this page updates on its own. | Recibimos tus documentos y los estamos revisando. Los depósitos, las transferencias y las inversiones a plazo fijo se habilitan en cuanto se verifique tu identidad; esta página se actualiza sola. |
| `dashboard.kyc.review_body (routeA)` | We received your documents and are checking them. Deposits and transfers unlock as soon as your identity is verified; this page updates on its own. | Recibimos tus documentos y los estamos revisando. Los depósitos y las transferencias se habilitan en cuanto se verifique tu identidad; esta página se actualiza sola. |
| `dashboard.kyc.rejected_body` | Deposits, transfers and fixed-term investments remain locked on this account. If you believe this is a mistake, contact our compliance team: | Los depósitos, las transferencias y las inversiones a plazo fijo siguen bloqueados en esta cuenta. Si crees que es un error, escribe a nuestro equipo de cumplimiento: |
| `dashboard.kyc.rejected_body (routeA)` | Deposits and transfers remain locked on this account. If you believe this is a mistake, contact our compliance team: | Los depósitos y las transferencias siguen bloqueados en esta cuenta. Si crees que es un error, escribe a nuestro equipo de cumplimiento: |
| `dashboard.kyc.suspended_body` | Operations on this account are suspended for compliance reasons: deposits, transfers and fixed-term investments are locked. For details, contact our compliance team: | Las operaciones de esta cuenta están suspendidas por motivos de cumplimiento: los depósitos, las transferencias y las inversiones a plazo fijo están bloqueados. Para más información, escribe a nuestro equipo de cumplimiento: |
| `dashboard.kyc.suspended_body (routeA)` | Operations on this account are suspended for compliance reasons: deposits and transfers are locked. For details, contact our compliance team: | Las operaciones de esta cuenta están suspendidas por motivos de cumplimiento: los depósitos y las transferencias están bloqueados. Para más información, escribe a nuestro equipo de cumplimiento: |
| `dashboard.balance.aria` | Sovereign Vault balance | Saldo de la Bóveda Soberana |
| `dashboard.balance.name` | Sovereign Vault | Bóveda Soberana |
| `dashboard.balance.loading` | Loading your vault… | Cargando tu bóveda… |
| `dashboard.spei.title` | Deposit via SPEI | Depósito por SPEI |
| `dashboard.spei.loading` | Loading deposit details… | Cargando los datos de depósito… |
| `dashboard.gold.not_trading` | Gold isn't trading right now. Your gold stays in custody. | El oro no se está operando en este momento. Tu oro sigue en custodia. |
| `dashboard.gold.held` | Held as segregated, numbered bars by an irrevocable custody trust (fideicomiso), outside our balance sheet. | Resguardado en lingotes segregados y numerados por un fideicomiso irrevocable de custodia, fuera de nuestro balance. |
| `dashboard.gold.fee` | Custody fee (storage and insurance): | Comisión de custodia (almacenaje y seguro): |
| `dashboard.gold.on_gold` | on the gold held each day, charged in gold at each month's close. | sobre el oro resguardado cada día, cobrada en oro al cierre de cada mes. |
| `dashboard.assets.caption` | Assets in your vault, with their price and daily change | Activos de tu bóveda, con su precio y su variación del día |
| `dashboard.home.load_failed` | Could not load your vault | No se pudo cargar tu bóveda |
| `dashboard.home.cash_caption` | Your vault account over time, movement by movement. | Tu cuenta de bóveda en el tiempo, movimiento por movimiento. |
| `dashboard.home.open_after` | Deposits open once you're verified | Los depósitos se habilitan cuando se verifique tu identidad |
| `dashboard.home.stale` | Showing the last vault data received. | Se muestran los últimos datos recibidos de la bóveda. |
| `dashboard.allocation.subtitle` | Your vault, part by part. | Tu bóveda, parte por parte. |
| `dashboard.allocation.first` | Your allocation appears with your first deposit. | Tu distribución aparece con tu primer depósito. |
| `dashboard.allocation.appear` | Cash and investments appear here as your vault fills. | El efectivo y las inversiones aparecen aquí conforme se llena tu bóveda. |
| `dashboard.chart.first` | Your first deposit starts the line. | Tu primer depósito comienza la línea. |
| `dashboard.allocation.sofom_contracts` | SOFOM mutuum contracts | Contratos de mutuo SOFOM |
| `dashboard.allocation.in_vault_account` | In your vault account | En tu cuenta de bóveda |
| `dashboard.load.vault_format` | The vault response does not match the expected format. | La respuesta de la bóveda no tiene el formato esperado. |

### documents (5)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `documents.no_statements_yet_your_first_one` | No statements yet. Your first one starts with your first deposit. | Aún no hay estados de cuenta. El primero empieza con tu primer depósito. |
| `documents.no_documents_yet_your_first_statement` | No documents yet. Your first statement starts with your first deposit, and every executed order issues a trade confirmation. | Aún no hay documentos. Tu primer estado de cuenta empieza con tu primer depósito, y cada orden ejecutada genera una confirmación de operación. |
| `documents.net_credited_to_your_account` | Net credited to your account | Neto abonado a tu cuenta |
| `documents.credits` | Credits | Abonos |
| `documents.deposit` | Deposit | Depósito (SPEI) |

### error (11)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `error.SALDO_INSUFICIENTE` | Insufficient available balance in your vault. | No tienes saldo disponible suficiente en tu bóveda. |
| `error.CUENTA_CONGELADA` | Your vault account is frozen. | Tu cuenta de bóveda no está disponible para esta operación. |
| `error.CUENTA_CERRADA` | Your vault account is closed. | Tu cuenta de bóveda está cerrada. |
| `error.LIQUIDEZ_SOFOM_INSUFICIENTE` | The credit division cannot settle this contract right now. Please try again later. | La división de crédito no puede liquidar este contrato en este momento. Intenta más tarde. |
| `error.SPEI_DUPLICADO` | That SPEI transfer was already credited. | Esa transferencia SPEI ya se había abonado. |
| `error.LIQUIDEZ_MUTUOS` | The credit division cannot complete this right now without additional capital. | La división de crédito no puede completar esta operación ahora sin capital adicional. |
| `error.LIMITE_PLANES` | You have the maximum of 20 savings plans. Cancel one to create another. | Tienes el máximo de 20 planes de ahorro. Cancela uno para crear otro. |
| `error.PLAN_CANCELADO` | This savings plan was already cancelled: it cannot be paused or resumed. | Este plan de ahorro ya estaba cancelado: no se puede pausar ni reanudar. |
| `error.SPEI_NO_DISPONIBLE` | SPEI transfers out aren't available right now. Nothing was sent; your money stays in your vault. | Las transferencias SPEI salientes no están disponibles en este momento. No se envió nada; tu dinero sigue en tu bóveda. |
| `error.ORO_NO_DISPONIBLE` | Gold isn't trading right now. Nothing changed; your gold stays in custody. | El oro no se está operando en este momento. Nada cambió; tu oro sigue en custodia. |
| `error.ORO_SIN_EXISTENCIAS` | There isn't enough unallocated gold in custody for this purchase. Try a smaller amount. | No hay suficiente oro sin asignar en custodia para esta compra. Intenta con un monto menor. |

### gold (6)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `gold.one_operation_the_gold_is_sold` | One operation: the gold is sold at the bid, the pesos are credited and the SPEI transfer leaves. If the receiving bank returns it, the pesos come back to your vault. | Una sola operación: el oro se vende al precio de compra, los pesos se abonan y sale la transferencia SPEI. Si el banco receptor la devuelve, los pesos regresan a tu bóveda. |
| `gold.stays_in_your_vault` | Stays in your vault | Se queda en tu bóveda |
| `gold.sold_credited_and_sent_by_spei` | Sold, credited and sent by SPEI | Vendido, abonado y enviado por SPEI |
| `gold.bought_gold_is_allocated_metal_in` | Bought gold is allocated metal in the custody trust's segregated bars; every bar is listed with the reserve proof. | El oro comprado es metal asignado en los lingotes segregados del fideicomiso de custodia; cada lingote aparece en la prueba de reserva. |
| `gold.allocated_to_your_vault` | Allocated to your vault | Asignado a tu bóveda |
| `gold.paid_into_your_vault` | Paid into your vault | Abonado en tu bóveda |

### inbox (10)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `inbox.deposits_withdrawals_trades_and_fixed_term` | Deposits, withdrawals, trades and fixed-term investments in one ledger, newest first, to the cent. Each line opens its transfer, its trade confirmation or its asset. | Depósitos, retiros, operaciones e inversiones a plazo fijo en un solo libro, del más reciente al más antiguo, al centavo. Cada línea abre su transferencia, su confirmación de operación o su activo. |
| `inbox.deposits_withdrawals_trades_and_fixed_term (routeA)` | Deposits, withdrawals and trades in one ledger, newest first, to the cent. | Depósitos, retiros y operaciones en un solo libro, del más reciente al más antiguo, al centavo. |
| `inbox.no_movements_yet_your_deposits_trades` | No movements yet. Your deposits, trades and withdrawals will show here. | Aún no hay movimientos. Aquí aparecerán tus depósitos, operaciones y retiros. |
| `inbox.deposit_received` | Deposit received | Depósito recibido |
| `inbox.a_deposit_went_back_to_the` | A deposit went back to the sender | Un depósito regresó al emisor |
| `inbox.the_money_is_back_in_your` | {amount}{n} · the money is back in your vault | {amount}{n} · el dinero está de vuelta en tu bóveda |
| `inbox.deposits` | Deposits | Depósitos |
| `inbox.yield` | Yield | Rendimientos |
| `inbox.savings_plan` | Savings plan | Plan de ahorro |
| `inbox.deposit` | Deposit | Depósito |

### ops (32)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `ops.gold_custody` | Gold custody | Custodia de oro |
| `ops.kyc_reviews_of_individuals_and_companies` | KYC reviews of individuals and companies, SPEI clarifications and gold custody. Times are Mexico City. | Revisiones de KYC de personas y empresas, aclaraciones SPEI y custodia de oro. Las horas son de la Ciudad de México. |
| `ops.vault_location` | Vault location | Ubicación en bóveda |
| `ops.in_custody` | In custody | En custodia |
| `ops.the_fiduciary_has_not_attested_to` | The fiduciary has not attested to this trust's bars yet. | El fiduciario aún no ha emitido una constancia de los lingotes de este fideicomiso. |
| `ops.demo_trust` | Demo trust | Fideicomiso de demostración |
| `ops.neither_this_trust_nor_its_bars` | Neither this trust nor its bars exist. It is never used outside demo mode. | Ni este fideicomiso ni sus lingotes existen. Nunca se usa fuera del modo de demostración. |
| `ops.trust` | Trust | Fideicomiso |
| `ops.administration_and_custody_irrevocable` | Administration and custody, irrevocable | Administración y custodia, irrevocable |
| `ops.bars_in_custody` | Bars in custody | Lingotes en custodia |
| `ops.no_bars_are_registered_in_this` | No bars are registered in this trust. | No hay lingotes registrados en este fideicomiso. |
| `ops.gold_in_custody` | Gold in custody | Oro en custodia |
| `ops.100_held_in_trust` | (100% held in trust) | (100% en fideicomiso) |
| `ops.custody_fee_read_only` | Custody fee (read-only) | Comisión de custodia (solo lectura) |
| `ops.could_not_load_the_gold_in` | Could not load the gold in custody | No se pudo cargar el oro en custodia |
| `ops.no_trust_is_registered` | No trust is registered. | No hay ningún fideicomiso registrado. |
| `ops.i_confirmed_with_the_fiduciary_that` | I confirmed with the fiduciary that these bars leave the vault. A bar taken out never comes back. | Confirmé con el fiduciario que estos lingotes salen de la bóveda. Un lingote retirado nunca regresa. |
| `ops.the_attestation_states_what_is_in` | The attestation states what is in custody. | La constancia declara lo que está en custodia. |
| `ops.bars_in_the_trust` | Bars in the trust | Lingotes en el fideicomiso |
| `ops.it_is_compared_with_the_bars` | It is compared with the bars in custody now, not on that date. | Se compara con los lingotes en custodia ahora, no en esa fecha. |
| `ops.totals_of_the_trust_as_the` | Totals of the trust, as the signed document states them. | Totales del fideicomiso, como los declara el documento firmado. |
| `ops.of_every_bar_in_the_trust` | Of every bar in the trust once this batch is in, if the fiduciary states it. | De todos los lingotes del fideicomiso una vez ingresado este lote, si el fiduciario lo declara. |
| `ops.their_account_opens_for_deposits_transfers` | Their account opens for deposits, transfers and investing, with a {choice} onboarding risk tier. | Su cuenta se abre para depósitos, transferencias e inversiones, con un nivel de riesgo inicial {choice}. |
| `ops.one_of_those_bars_is_no` | One of those bars is no longer in custody in this trust. Refresh the inventory. | Uno de esos lingotes ya no está en custodia en este fideicomiso. Actualiza el inventario. |
| `ops.this_trust_already_has_an_attestation` | This trust already has an attestation of that date or a later one. | Este fideicomiso ya tiene una constancia de esa fecha o posterior. |
| `ops.demo_and_live_gold_cannot_be` | Demo and live gold cannot be mixed: check the trust and the serial numbers (DEMO-…). | No se puede mezclar oro de demostración con oro real: revisa el fideicomiso y los números de serie (DEMO-…). |
| `ops.this_trust_is_not_active_it` | This trust is not active: it takes no new bars or attestations. | Este fideicomiso no está activo: no admite lingotes ni constancias nuevas. |
| `ops.credited_by_the_receiving_bank` | Credited by the receiving bank | Abonado por el banco receptor |
| `ops.the_receiving_bank_confirmed_that_the` | The receiving bank confirmed that the transfer was credited to the destination account. | El banco receptor confirmó que la transferencia se abonó en la cuenta de destino. |
| `ops.the_receiving_bank_confirmed_that_the_2` | The receiving bank confirmed that the amount credited matches the amount that was sent. | El banco receptor confirmó que el monto abonado coincide con el monto enviado. |
| `ops.serial_refiner_fineness_fine_weight_mg` | serial; refiner; fineness; fine weight (mg); vault location | serie; refinador; ley; peso fino (mg); ubicación en bóveda |
| `ops.the_vault_location_has_1_to` | {at}the vault location has 1 to 200 characters, without \| or \. | {at}la ubicación en bóveda tiene de 1 a 200 caracteres, sin \| ni \. |

### reserve (31)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `reserve.allocated_gold_custody_trust` | Allocated gold · custody trust | Oro asignado · fideicomiso de custodia |
| `reserve.the_gold_clients_hold_is_fine` | The gold clients hold is fine gold (999.9) in numbered bars, held by an irrevocable administration and custody trust (fideicomiso de administración y custodia) outside our balance sheet. Each snapshot publishes the list of the bars in custody, never where they sit in the vault. Your browser rehashes the list and checks it against the snapshot. | El oro de los clientes es oro fino (999.9) en lingotes numerados, resguardado por un fideicomiso irrevocable de administración y custodia fuera de nuestro balance. Cada corte publica la lista de los lingotes en custodia, nunca dónde están dentro de la bóveda. Tu navegador vuelve a calcular el hash de la lista y lo compara con el corte. |
| `reserve.this_snapshot_was_published_before_gold` | This snapshot was published before gold custody began. The next one includes the gold and its bars. | Este corte se publicó antes de que comenzara la custodia de oro. El siguiente incluye el oro y sus lingotes. |
| `reserve.demo_trust` | Demo trust | Fideicomiso de demostración |
| `reserve.administration_and_custody_trust` | Administration and custody trust | Fideicomiso de administración y custodia |
| `reserve.the_trust` | The trust | El fideicomiso |
| `reserve.trust_hash` | trust {folio} hash | hash del fideicomiso {folio} |
| `reserve.an_attestation_is_dated_before_the` | An attestation is dated before the snapshot: bars deposited or withdrawn since then make the two differ. | Una constancia tiene fecha anterior al corte: los lingotes depositados o retirados desde entonces hacen que difieran. |
| `reserve.bars_in_custody` | Bars in custody | Lingotes en custodia |
| `reserve.trust_folio` | Trust folio | Folio del fideicomiso |
| `reserve.to_check_it_yourself_write_sc` | To check it yourself: write “SC-POR-v1:lingotes”, the number of bars and, for each bar in the order listed, its fiduciary, folio, refiner, serial number, fineness (one decimal), fine gold in milligrams (eight decimals) and CUSTODIA (DEMOSTRACION for a demo bar). Each field is its length in UTF-8 bytes, a colon and the value; join them with “\|”. The SHA-256 of that text is the inventory hash. | Para comprobarlo tú mismo: escribe “SC-POR-v1:lingotes”, el número de lingotes y, para cada lingote en el orden listado, su fiduciario, folio, refinador, número de serie, ley (un decimal), oro fino en miligramos con ocho decimales (un lingote de 999.900 g es 999900.00000000) y CUSTODIA (DEMOSTRACION si es de demostración). Cada campo se escribe como su longitud en bytes UTF-8, dos puntos y el valor; únelos con “\|”. El SHA-256 de ese texto es el hash del inventario. |
| `reserve.a_leaf_in_the_usd_tree` | . A leaf in the USD tree, under the same account, backed by the dollars in custody. | . Una hoja del árbol en USD, de la misma cuenta, respaldada por los dólares en custodia. |
| `reserve.a_leaf_in_the_gold_tree` | . A leaf in the gold tree, under the same account, backed by bars held in trust. {mark} | . Una hoja del árbol de oro, de la misma cuenta, respaldada por lingotes en fideicomiso. {mark} |
| `reserve.synthetic_capital_published_identical_to_its` | {choice} Synthetic Capital published, identical to its public copy, and all balances together equal the cash held in custody{choice2}. | {choice} que publicó Synthetic Capital, idénticas a su copia pública, y la suma de todos los saldos es igual al efectivo en custodia{choice2}. |
| `reserve.cash_in_custody_what_we_owe` | Cash in custody ÷ what we owe clients | Efectivo en custodia ÷ lo que debemos a los clientes |
| `reserve.custody_against_liabilities` | Custody against liabilities | Custodia frente a pasivos |
| `reserve.total_custody_assets` | Total custody assets | Activos totales en custodia |
| `reserve.the_gold_clients_hold_has_its` | The gold clients hold has its own tree, in milligrams of fine gold, committed in the same snapshot together with the list of the numbered bars that back it. The bars belong to an irrevocable custody trust (fideicomiso), outside our balance sheet, and must weigh at least the gold held for clients. | El oro de los clientes tiene su propio árbol, en miligramos de oro fino, comprometido en el mismo corte junto con la lista de los lingotes numerados que lo respaldan. Los lingotes pertenecen a un fideicomiso irrevocable de custodia, fuera de nuestro balance, y deben pesar al menos lo que se resguarda para los clientes. |
| `reserve.held_in_trust_for_clients` | Held in trust for clients | Resguardado en fideicomiso para clientes |
| `reserve.each_asset_clients_hold_has_its` | Each asset clients hold has its own tree, committed in the same snapshot. Its root totals the units owed to clients. Custody of the underlying assets is not attested yet, so these roots prove that your positions are included and counted, not that they are backed. | Cada activo de los clientes tiene su propio árbol, comprometido en el mismo corte. Su raíz suma las unidades adeudadas a los clientes. La custodia de los activos subyacentes todavía no cuenta con constancia, así que estas raíces prueban que tus posiciones están incluidas y contadas, no que estén respaldadas. |
| `reserve.a_trust_s_bars_do_not` | A trust's bars do not add up to what the list says of it. | Los lingotes de un fideicomiso no suman lo que la lista dice de él. |
| `reserve.the_bars_weigh_less_than_the` | The bars weigh less than the gold held in trust. | Los lingotes pesan menos que el oro resguardado en fideicomiso. |
| `reserve.the_gold_held_in_trust_is` | The gold held in trust is less than the gold owed to clients. | El oro en fideicomiso es menor que el oro que se debe a los clientes. |
| `reserve.the_published_cash_in_custody_pesos` | The published cash in custody (pesos or dollars) is less than what is owed in it. | El efectivo en custodia publicado (pesos o dólares) es menor que lo que se debe en esa moneda. |
| `reserve.the_gold_published_as_held_in` | The gold published as held in trust, or the bars backing it, weigh less than the gold owed to clients. | El oro publicado como resguardado en fideicomiso, o los lingotes que lo respaldan, pesan menos que el oro que se debe a los clientes. |
| `reserve.fragment_see_the_bars` | See the bars | Ver los lingotes |
| `reserve.fragment_one_position` |  and your position hash up to the roots |  y tu posición llegan con sus hashes a las raíces |
| `reserve.fragment_positions` |  and your {count} positions hash up to the roots |  y tus {count} posiciones llegan con sus hashes a las raíces |
| `reserve.fragment_roots` |  hash up to the roots |  llegan con sus hashes a las raíces |
| `reserve.fragment_root` |  hashes up to the root |  llega con su hash a la raíz |
| `reserve.fragment_gold_in_trust` |  and the gold held in trust |  y el oro resguardado en fideicomiso |

### shell (19)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `shell.nav.vault` | Vault | Bóveda |
| `shell.held_never_lent` | Every peso is held in custody, never lent. | Cada peso se resguarda en custodia; nunca se presta. |
| `shell.landing.eyebrow` | Custody Vault & Treasury · Austrian school | Bóveda de Custodia Patrimonial y Tesorería · Escuela austriaca |
| `shell.landing.headline` | Your money is actually there. | Tu dinero sí está ahí. |
| `shell.landing.headline_accent` | All of it, all the time. | Todo, todo el tiempo. |
| `shell.landing.description` | Synthetic Capital is a custody vault and treasury in Mexico for people and businesses: your pesos stay in custody 1:1, your gold is allocated metal held in trust, and nothing is lent with a maturity mismatch. Every balance comes with cryptographic proof that it is backed. | Synthetic Capital es una bóveda de custodia y tesorería en México para personas y empresas: tus pesos se resguardan 1:1 en custodia, tu oro es metal asignado en fideicomiso y nada se presta con descalce de plazos. Cada saldo tiene una prueba criptográfica de que está respaldado. |
| `shell.landing.vault_title` | 100% reserve vault | Bóveda con reserva del 100% |
| `shell.landing.vault_body` | Every peso you deposit stays in custody as a real, liquid peso. Vault money is never lent, and the database rejects any transaction that would break that rule. | Cada peso que depositas se resguarda en custodia como un peso real y líquido. El dinero de la bóveda nunca se presta, y la base de datos rechaza cualquier operación que rompa esa regla. |
| `shell.landing.gold_title` | Allocated gold, held in trust | Oro asignado, en fideicomiso |
| `shell.landing.gold_body` | Gold you buy is metal in numbered bars, held by an irrevocable custody trust (fideicomiso) outside our balance sheet. Every bar's serial number is published with the reserve proof. | El oro que compras es metal en lingotes numerados, resguardado por un fideicomiso irrevocable de custodia fuera de nuestro balance. El número de serie de cada lingote se publica con la prueba de reserva. |
| `shell.landing.lending_title` | Lending only from time deposits | Préstamos solo con depósitos a plazo |
| `shell.landing.lending_body` | Loans are funded only by money you choose to lock in a fixed-term mutuum contract, and only to borrowers whose loans mature on or before your contract does. | Los préstamos se fondean únicamente con el dinero que decides comprometer en un contrato de mutuo a plazo fijo, y solo a acreditados cuyos préstamos vencen a más tardar cuando vence tu contrato. |
| `shell.landing.proof_title` | Proof of Reserve you can check | Prueba de reserva que puedes comprobar |
| `shell.landing.proof_body` | Every balance is a leaf in a Merkle sum tree. Your browser recomputes the published root from your own leaf, without trusting us. | Cada saldo es una hoja de un árbol de sumas de Merkle. Tu navegador recalcula la raíz publicada a partir de tu propia hoja, sin confiar en nosotros. |
| `shell.landing.footer` | IFPE (electronic payment fund institution) and SOFOM (multiple-purpose financial company) operate as segregated entities. Allocated gold is held in an irrevocable custody trust (fideicomiso), outside our balance sheet. | La IFPE (institución de fondos de pago electrónico) y la SOFOM (sociedad financiera de objeto múltiple) operan como entidades separadas. El oro asignado se resguarda en un fideicomiso irrevocable de custodia, fuera de nuestro balance. |
| `shell.landing.client_deposits` | Client deposits | Depósitos de clientes |
| `shell.landing.cash_in_custody` | Cash in custody | Efectivo en custodia |
| `shell.landing.reserve_ratio` | Reserve ratio | Razón de reserva |
| `shell.landing.reserve_mismatch` | Mismatch | No coincide |

### taxes (8)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `taxes.yes_sofom` | Yes (SOFOM) | Sí (SOFOM) |
| `taxes.nominal_figures_from_the_gold_tax` | Nominal figures from the gold tax lots: the cost is not adjusted for inflation (INPC). A transfer sent and the custody fee paid in gold are valued at the reference (mid) price. | Cifras nominales de los lotes fiscales de oro: el costo no se actualiza por inflación (INPC). Una transferencia enviada y la comisión de custodia pagada en oro se valúan al precio de referencia (medio). |
| `taxes.fixed_term_interest_the_sofom_withholds` | Fixed-term interest: the SOFOM withholds ISR when it pays each contract{choice} (LISR art. 54). It is booked in its ledger and shown above as ISR withheld. | Intereses a plazo fijo: la SOFOM retiene ISR al pagar cada contrato{choice} (art. 54 LISR). Se registra en su libro y se muestra arriba como ISR retenido. |
| `taxes.a_year_on_the_capital_by` | , {interest_withholding_annual} a year on the capital by days held | , {interest_withholding_annual} anual sobre el capital por los días transcurridos |
| `taxes.no_gold_entered_or_left_your` | No gold entered or left your vault in {year}. | No entró ni salió oro de tu bóveda en {year}. |
| `taxes.its_net_result_is_reported_for` | Its net result is reported for your annual return, like a commodity's: no ISR is withheld on it here and it is not estimated. Transfers, physical deposits and the custody fee paid in gold are valued at the reference (mid) price; the cost is nominal, not adjusted for inflation (INPC). | Su resultado neto se informa para tu declaración anual, como el de una materia prima: aquí no se le retiene ISR y no se estima. Las transferencias, los depósitos físicos y la comisión de custodia pagada en oro se valúan al precio de referencia (medio); el costo es nominal, sin actualizar por inflación (INPC). |
| `taxes.physical_deposits` | Physical deposits | Depósitos físicos |
| `taxes.custody_fee_paid_in_gold` | Custody fee paid in gold | Comisión de custodia pagada en oro |

### transfers (11)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `transfers.every_spei_transfer_in_and_out` | Every SPEI transfer in and out of your vault: where it is, its tracking key and its Banxico receipt (CEP). Something wrong? Open a clarification from the transfer. | Cada transferencia SPEI que entra o sale de tu bóveda: dónde está, su clave de rastreo y su comprobante de Banxico (CEP). ¿Algo no cuadra? Abre una aclaración desde la transferencia. |
| `transfers.deposit` | Deposit | Depósito |
| `transfers.deposits_withdrawals_and_payments_newest_first` | Deposits, withdrawals and payments, newest first | Depósitos, retiros y pagos, del más reciente al más antiguo |
| `transfers.no_spei_transfers_yet_deposits_to` | No SPEI transfers yet. Deposits to your CLABE and withdrawals to your bank account show here, with their tracking key and Banxico receipt. | Aún no hay transferencias SPEI. Los depósitos a tu CLABE y los retiros a tu cuenta bancaria aparecen aquí, con su clave de rastreo y su comprobante de Banxico. |
| `transfers.demo_deposit` | Demo deposit | Depósito de demostración |
| `transfers.deposit_from` | Deposit from {who} | Depósito de {who} |
| `transfers.a_simulated_deposit_no_bank_sent` | A simulated deposit: no bank sent it. | Depósito simulado: ningún banco lo envió. |
| `transfers.credited_to_your_available_cash` | Credited to your available cash. | Abonado a tu efectivo disponible. |
| `transfers.your_account_could_not_receive_it` | Your account could not receive it, so it went back to the sending bank. Nothing was credited. | Tu cuenta no pudo recibirlo, así que regresó al banco emisor. No se abonó nada. |
| `transfers.credits_it_once_spei_settles_it` | {receiver} credits it once SPEI settles it, usually within seconds. | {receiver} lo abona cuando SPEI lo liquida, normalmente en segundos. |
| `transfers.it_was_never_credited_to_your` | It was never credited to your account, so there is no CEP for it. | Nunca se abonó en tu cuenta, así que no tiene CEP. |

### treasury (3)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `treasury.with_an_active_role_you_act` | With an active role you act for the company from your own sign-in: its vault, with what your role allows, and every action recorded in the company's log. To leave a role, ask the company to revoke it. | Con un rol activo actúas por la empresa desde tu propio acceso: su bóveda, con lo que tu rol permite, y cada acción queda registrada en la bitácora de la empresa. Para dejar un rol, pide a la empresa que lo revoque. |
| `treasury.read_only_the_vault_proof_of` | Read only: the vault, Proof of Reserve and the Tax Center. | Solo lectura: la bóveda, la prueba de reserva y el Centro fiscal. |
| `treasury.deposit` | Deposit | Depositar |

### ui (1)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `ui.back_to_my_own_vault` | Back to my own vault | Volver a mi propia bóveda |

### verify (29)

| Key | English | es-MX (proposed) |
| --- | --- | --- |
| `verify.mexican_financial_regulation_requires_it_before` | Mexican financial regulation requires it before your company can deposit, withdraw or invest. Keep the acta constitutiva and your legal representative's power of attorney at hand. | La regulación financiera mexicana lo exige antes de que tu empresa pueda depositar, retirar o invertir. Ten a la mano el acta constitutiva y el poder de tu representante legal. |
| `verify.mexican_financial_regulation_requires_it_before (routeA)` | Mexican financial regulation requires it before your company can deposit or withdraw. Keep the acta constitutiva and your legal representative's power of attorney at hand. | La regulación financiera mexicana lo exige antes de que tu empresa pueda depositar o retirar. Ten a la mano el acta constitutiva y el poder de tu representante legal. |
| `verify.mexican_financial_regulation_requires_it_before_2` | Mexican financial regulation requires it before you can deposit, withdraw or invest. Keep your INE at hand. | La regulación financiera mexicana lo exige antes de que puedas depositar, retirar o invertir. Ten a la mano tu INE. |
| `verify.mexican_financial_regulation_requires_it_before_2 (routeA)` | Mexican financial regulation requires it before you can deposit or withdraw. Keep your INE at hand. | La regulación financiera mexicana lo exige antes de que puedas depositar o retirar. Ten a la mano tu INE. |
| `verify.where_the_money_you_will_deposit` | Where the money you will deposit mainly comes from. | De dónde proviene principalmente el dinero que vas a depositar. |
| `verify.are_you_or_have_you_been` | Are you, or have you been in the last year, a person with a prominent public function (for example a minister, legislator, judge, governor, mayor, senior official of a state-owned company or a political party leader), or are you the spouse, a relative or a close associate of one? | ¿Eres, o has sido en el último año, una persona con una función pública destacada (por ejemplo, titular de una secretaría, legislador, juez, gobernador, presidente municipal, alto funcionario de una empresa del Estado o dirigente de un partido político), o eres cónyuge, familiar o persona cercana de alguien así? |
| `verify.biometric_data_notice` | Biometric data notice | Aviso sobre datos biométricos |
| `verify.to_open_your_account_remotely_we` | To open your account remotely we must confirm that you are the person on the INE. Your camera takes a few frames of your face, which are compared with the photo on your credential. Under Mexico's personal data protection law (LFPDPPP), biometric data is {mark}, so we need your express consent. | Para abrir tu cuenta a distancia debemos confirmar que eres la persona de la INE. Tu cámara toma algunas imágenes de tu rostro, que se comparan con la foto de tu credencial. Según la Ley Federal de Protección de Datos Personales en Posesión de los Particulares (LFPDPPP), los datos biométricos son {mark}, así que necesitamos tu consentimiento expreso. |
| `verify.sensitive_personal_data` | sensitive personal data | datos personales sensibles |
| `verify.identity_verification_liveness_check_and_1` | {mark} identity verification (liveness check and 1:1 face match) required by anti-money-laundering rules. It is not used for anything else. | {mark} verificación de identidad (prueba de vida y comparación facial 1:1) exigida por las reglas para prevenir operaciones con recursos de procedencia ilícita. No se usa para nada más. |
| `verify.purpose` | Purpose: | Finalidad: |
| `verify.synthetic_capital_and_its_identity_verification` | {mark} Synthetic Capital and its identity-verification provider. | {mark} Synthetic Capital y su proveedor de verificación de identidad. |
| `verify.who_processes_it` | Who processes it: | Quién los trata: |
| `verify.not_the_images_themselves_but_a` | {mark} not the images themselves, but a permanent audit record of each attempt: the result and the provider's signed report, the face-match score (not shown to you), cryptographic fingerprints (SHA-256) of the images, the CURP and voter key read from your INE, the IP address and browser of the submission, and the time of your consent. | {mark} no las imágenes, sino un registro de auditoría permanente de cada intento: el resultado y el reporte firmado del proveedor, el puntaje de coincidencia facial (no se te muestra), las huellas criptográficas (SHA-256) de las imágenes, la CURP y la clave de elector leídas de tu INE, la dirección IP y el navegador del envío, y la hora de tu consentimiento. |
| `verify.what_we_keep` | What we keep: | Qué conservamos: |
| `verify.anti_money_laundering_rules_require_us` | {mark} anti-money-laundering rules require us to keep identification records for at least 10 years after the relationship ends, so a cancellation request cannot erase this audit record before then. | {mark} las reglas para prevenir operaciones con recursos de procedencia ilícita nos obligan a conservar los registros de identificación al menos 10 años después de que termine la relación, por lo que una solicitud de cancelación no puede borrar este registro de auditoría antes de ese plazo. |
| `verify.how_long` | How long: | Por cuánto tiempo: |
| `verify.remote_verification_requires_this_consent_if` | {mark} remote verification requires this consent; if you do not give it, contact us to ask about alternatives. To get our full privacy notice (aviso de privacidad integral), exercise your ARCO rights (access, rectification, cancellation, opposition) or withdraw this consent, write to {mark2}. | {mark} la verificación a distancia requiere este consentimiento; si no lo otorgas, escríbenos para preguntar por alternativas. Para obtener nuestro aviso de privacidad integral, ejercer tus derechos ARCO (acceso, rectificación, cancelación, oposición) o revocar este consentimiento, escribe a {mark2}. |
| `verify.your_choice` | Your choice: | Tu decisión: |
| `verify.i_consent_to_synthetic_capital_processing` | I consent to Synthetic Capital processing my biometric data (images of my face and of my INE) to verify my identity, as described above. | Consiento que Synthetic Capital trate mis datos biométricos (imágenes de mi rostro y de mi INE) para verificar mi identidad, como se describe arriba. |
| `verify.accepting_is_your_electronic_signature_we` | Accepting is your electronic signature: we record the version, the time, and the device you submit from. | Aceptar es tu firma electrónica: registramos la versión, la hora y el dispositivo desde el que envías. |
| `verify.accept_the_account_agreement_the_privacy` | Accept the account agreement, the privacy notice and the sworn statement to submit. | Acepta el contrato de cuenta, el aviso de privacidad y la declaración bajo protesta para enviar. |
| `verify.investment_returns` | Investment returns | Rendimientos de inversiones |
| `verify.choose_where_the_money_you_will` | Choose where the money you will deposit comes from. | Elige de dónde proviene el dinero que vas a depositar. |
| `verify.deposits_withdrawals_trading_and_fixed_term` | Deposits, withdrawals, trading and fixed-term investments are now enabled on your account. | Los depósitos, retiros, operaciones e inversiones a plazo fijo ya están habilitados en tu cuenta. |
| `verify.deposits_withdrawals_trading_and_fixed_term (routeA)` | Deposits and withdrawals are now enabled on your account. | Los depósitos y retiros ya están habilitados en tu cuenta. |
| `verify.accepted_the_representation_deposits_transfers_and` | {value} accepted the representation. Deposits, transfers and investments unlock as soon as the record is verified; this page updates on its own. | {value} aceptó la representación. Los depósitos, las transferencias y las inversiones se habilitan en cuanto se verifique el expediente; esta página se actualiza sola. |
| `verify.accepted_the_representation_deposits_transfers_and (routeA)` | {value} accepted the representation. Deposits and transfers unlock as soon as the record is verified; this page updates on its own. | {value} aceptó la representación. Los depósitos y las transferencias se habilitan en cuanto se verifique el expediente; esta página se actualiza sola. |
| `verify.your_vault_is_unlocked_to_change` | Your vault is unlocked. To change the record or the legal representative from now on, contact our KYC desk. | Tu bóveda está habilitada. Para cambiar el expediente o el representante legal de ahora en adelante, comunícate con nuestra mesa de KYC. |
