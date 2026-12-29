//! Tareas periódicas en segundo plano.
//!
//! - Corte de Proof of Reserve cuando el ledger IFPE avanzó desde el último.
//! - Liquidación de mutuos vencidos (regreso de principal + interés a la IFPE)
//!   y marcado de créditos vencidos.
//! - Despacho de órdenes SPEI salientes (registro y consulta con el proveedor).
//! - Monitoreo PLD por lotes ([`aml::monitoreo`]): reglas de 7 y 30 días y de
//!   redes entre clientes, reevaluación de marcas diferidas, plazos de
//!   cumplimiento, sellado de la bitácora y entrega de notificaciones.
//! - Motor de disparo del mercado ([`mercado::pendiente::disparar`]): ejecuta
//!   las órdenes límite y stop que el precio vigente alcanzó; en la misma
//!   pasada, el programador de planes de ahorro
//!   ([`mercado::planes::ejecutar_vencidos`]) hace (u omite) cada compra
//!   vencida, y las alertas de precio ([`mercado::alertas::evaluar`]) que el
//!   precio vigente alcanzó se disparan.
//! - Comisión de custodia del oro ([`oro::custodia`]): almacenaje y seguro de
//!   los meses cerrados, cobrada en oro.
//! - Vencimiento de los pagos de empresas que nadie aprobó a tiempo
//!   ([`aprobaciones::vencer`]), cada minuto.
//! - Aclaraciones SPEI por vencer ([`avisos::recordar_aclaraciones`]): a la
//!   bitácora y por correo a los operadores.
//! - Oráculo de precios ([`oraculo::vigilar`], con `ORACULO_*`): el oro y el
//!   dólar de mercado, y la alerta de frescura.

use std::{sync::Arc, time::Duration};

use crate::{
    aml, auth::retiros, avisos, kyc::aprobaciones, mercado, oraculo, oro, patrimonio, reserva, sofom, spei,
    state::AppState,
};

pub fn lanzar(estado: AppState) {
    let (corte_seg, liquidacion_seg) = (estado.config.corte_intervalo_seg, estado.config.liquidacion_seg_activa());
    if corte_seg > 0 {
        let e = estado.clone();
        tokio::spawn(async move {
            let mut intervalo = tokio::time::interval(Duration::from_secs(corte_seg));
            loop {
                intervalo.tick().await;
                if let Err(err) = corte_si_hay_cambios(&e).await {
                    tracing::error!(codigo = err.codigo(), error = %err.detalle(), "falló el corte automático de reserva");
                }
            }
        });
    }
    let despacho_ms = estado.config.spei.despacho_intervalo_ms;
    if despacho_ms > 0 && !estado.pasarela.operativa() {
        // Sin participante liquidador no hay a quién enviar: las órdenes
        // (que no pueden crearse, ver `routes::exigir_spei`) esperan.
        tracing::warn!(
            pasarela = estado.pasarela.nombre(),
            "sin participante liquidador: el despachador SPEI no corre"
        );
    } else if despacho_ms > 0 {
        let e = estado.clone();
        tokio::spawn(async move {
            let mut intervalo = tokio::time::interval(Duration::from_millis(despacho_ms));
            intervalo.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                intervalo.tick().await;
                match spei::outbound::despachar(&e.pool, &*e.pasarela, &e.config.spei).await {
                    Ok(d) if d.cambios > 0 || d.errores > 0 => {
                        tracing::info!(
                            reclamadas = d.reclamadas,
                            cambios = d.cambios,
                            errores = d.errores,
                            "despacho SPEI"
                        )
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::error!(codigo = err.codigo(), error = %err.detalle(), "falló el despacho SPEI")
                    }
                }
                // El centavo de las verificaciones de CLABE (0034), con la misma pasarela.
                match patrimonio::verificacion::despachar(&e.pool, &*e.pasarela, &e.config.spei).await {
                    Ok(d) if d.cambios > 0 || d.errores > 0 => {
                        tracing::info!(
                            reclamadas = d.reclamadas,
                            cambios = d.cambios,
                            errores = d.errores,
                            "despacho de verificaciones de CLABE"
                        );
                        avisos::despachar_ya(&e);
                    }
                    Ok(_) => {}
                    Err(err) => tracing::error!(
                        codigo = err.codigo(),
                        error = %err.detalle(),
                        "falló el despacho de verificaciones de CLABE"
                    ),
                }
            }
        });
    }
    // La bandeja de salida de correos y los retiros de factores que cumplieron su espera (0040).
    let e = estado.clone();
    tokio::spawn(async move {
        let mut intervalo = tokio::time::interval(Duration::from_secs(30));
        intervalo.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            intervalo.tick().await;
            if let Err(err) = retiros::ejecutar_vencidos(&e).await {
                tracing::error!(target: "auth", codigo = err.codigo(), error = %err.detalle(), "falló el retiro de factores");
            }
            if let Err(err) = avisos::despachar(&e).await {
                tracing::error!(target: "correo", codigo = err.codigo(), error = %err.detalle(), "falló la bandeja de salida");
            }
        }
    });
    // Los totales de actividad de las cuentas anteriores a 0040, una por transacción.
    let e = estado.clone();
    tokio::spawn(async move {
        match patrimonio::actividad::sembrar_totales(&e.pool).await {
            Ok(0) => {}
            Ok(cuentas) => tracing::info!(cuentas, "totales de actividad sembrados"),
            Err(err) => {
                tracing::error!(codigo = err.codigo(), error = %err.detalle(), "falló la siembra de los totales de actividad")
            }
        }
    });
    let recordatorio_seg = estado.config.aclaraciones_recordatorio_intervalo_seg;
    if recordatorio_seg > 0 {
        let e = estado.clone();
        tokio::spawn(async move {
            let mut intervalo = tokio::time::interval(Duration::from_secs(recordatorio_seg));
            intervalo.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                intervalo.tick().await;
                if let Err(err) = avisos::recordar_aclaraciones(&e).await {
                    tracing::error!(target: "aclaraciones", codigo = err.codigo(), error = %err.detalle(), "falló el recordatorio de aclaraciones");
                }
            }
        });
    }
    let aml_seg = estado.config.pld.monitoreo_intervalo_seg;
    if aml_seg > 0 {
        let e = estado.clone();
        tokio::spawn(async move {
            let mut intervalo = tokio::time::interval(Duration::from_secs(aml_seg));
            intervalo.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                intervalo.tick().await;
                match aml::monitoreo::ciclo(&e.pool, &e.config.pld).await {
                    Ok(c) if c.alertas_lote + c.alertas_redes > 0 || c.errores > 0 => {
                        tracing::info!(target: "aml", ?c, "ciclo de monitoreo")
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::error!(target: "aml", codigo = err.codigo(), error = %err.detalle(), "falló el ciclo de monitoreo AML")
                    }
                }
            }
        });
    }
    let disparo_seg = estado.config.disparo_mercado_seg_activo();
    if disparo_seg > 0 {
        let e = estado.clone();
        tokio::spawn(async move {
            let mut intervalo = tokio::time::interval(Duration::from_secs(disparo_seg));
            intervalo.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                intervalo.tick().await;
                match mercado::pendiente::disparar(&e.pool, &e.config).await {
                    Ok(r) if r.ejecutadas + r.rechazadas + r.errores > 0 => {
                        tracing::info!(
                            revisadas = r.revisadas,
                            ejecutadas = r.ejecutadas,
                            rechazadas = r.rechazadas,
                            errores = r.errores,
                            "motor de disparo del mercado"
                        )
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::error!(codigo = err.codigo(), error = %err.detalle(), "falló el motor de disparo del mercado")
                    }
                }
                match mercado::planes::ejecutar_vencidos(&e.pool, &e.config).await {
                    Ok(r) if r.ejecutados + r.omitidos + r.errores > 0 => {
                        tracing::info!(
                            revisados = r.revisados,
                            ejecutados = r.ejecutados,
                            omitidos = r.omitidos,
                            errores = r.errores,
                            "programador de planes de ahorro"
                        )
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::error!(codigo = err.codigo(), error = %err.detalle(), "falló el programador de planes de ahorro")
                    }
                }
                match mercado::alertas::evaluar(&e.pool, &e.config).await {
                    Ok(r) if r.disparadas + r.errores > 0 => {
                        tracing::info!(
                            clientes = r.clientes,
                            disparadas = r.disparadas,
                            errores = r.errores,
                            "alertas de precio"
                        )
                    }
                    Ok(_) => {}
                    Err(err) => {
                        tracing::error!(codigo = err.codigo(), error = %err.detalle(), "falló la revisión de alertas de precio")
                    }
                }
            }
        });
    }
    // El oráculo de precios (0037): una observación por intervalo y la alerta de frescura.
    if let Some(config) = &estado.config.oraculo {
        match oraculo::OraculoPreciosHttp::nuevo(config) {
            Ok(o) => {
                tracing::info!(
                    target: "oraculo",
                    relevo = %config.url,
                    intervalo_seg = config.intervalo().as_secs(),
                    max_antiguedad_seg = config.max_antiguedad_seg,
                    "oráculo de precios"
                );
                tokio::spawn(oraculo::vigilar(Arc::new(o), estado.pool.clone()));
            }
            Err(e) => {
                tracing::error!(target: "oraculo", error = %e, "no se pudo armar el cliente del oráculo de precios")
            }
        }
    }
    let custodia_seg = estado.config.custodia_oro_intervalo_seg;
    if custodia_seg > 0 {
        let e = estado.clone();
        tokio::spawn(async move {
            let mut intervalo = tokio::time::interval(Duration::from_secs(custodia_seg));
            intervalo.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                intervalo.tick().await;
                match oro::custodia::cobrar_pendientes(&e.pool, &e.config, 1_000).await {
                    Ok(r) if r.pendientes > 0 => tracing::info!(
                        pendientes = r.pendientes,
                        cobrados = r.cobrados,
                        sin_cargo = r.sin_cargo,
                        en_espera = r.en_espera,
                        errores = r.errores,
                        "comisión de custodia del oro"
                    ),
                    Ok(_) => {}
                    Err(err) => tracing::error!(
                        codigo = err.codigo(),
                        error = %err.detalle(),
                        "falló el cobro de la comisión de custodia del oro"
                    ),
                }
            }
        });
    }
    let e = estado.clone();
    tokio::spawn(async move {
        let mut intervalo = tokio::time::interval(Duration::from_secs(60));
        intervalo.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            intervalo.tick().await;
            match aprobaciones::vencer(&e.pool).await {
                Ok(0) => {}
                Ok(vencidas) => tracing::info!(vencidas, "solicitudes de pago de empresas vencidas"),
                Err(err) => {
                    tracing::error!(codigo = err.codigo(), error = %err.detalle(), "falló el vencimiento de pagos de empresas")
                }
            }
        }
    });
    if liquidacion_seg > 0 {
        let e = estado;
        tokio::spawn(async move {
            let mut intervalo = tokio::time::interval(Duration::from_secs(liquidacion_seg));
            loop {
                intervalo.tick().await;
                liquidaciones(&e).await;
            }
        });
    }
}

/// Un corte nuevo cuando el ledger IFPE avanzó, o el del oro, o cambió el
/// inventario de lingotes en custodia (0036), desde el último publicado.
async fn corte_si_hay_cambios(e: &AppState) -> crate::AppResult<()> {
    let ultimo = reserva::ultimo_corte(&e.pool).await?;
    let actual = reserva::estado_actual(&e.pool).await?;
    let hay_cambios = ultimo.map_or(true, |c| {
        c.secuencia_ledger != actual.ledger.ultima_secuencia
            || c.oro.as_ref().map(|o| (o.secuencia_ledger, o.hash_inventario.as_str()))
                != Some((actual.oro.ledger.ultima_secuencia, actual.oro.hash_inventario.as_str()))
    });
    if hay_cambios {
        match reserva::generar_corte(&e.pool).await {
            Err(crate::AppError::Conflicto { codigo, .. }) if codigo == "CORTE_EN_CURSO" => {}
            otro => {
                otro?;
            }
        }
    }
    Ok(())
}

async fn liquidaciones(e: &AppState) {
    match sofom::credito::marcar_creditos_vencidos(&e.pool).await {
        Ok(n) if n > 0 => tracing::warn!(n, "créditos marcados como vencidos"),
        Ok(_) => {}
        Err(err) => tracing::error!(error = %err.detalle(), "no se pudieron marcar créditos vencidos"),
    }
    match sofom::puente::contratos_bloqueados_por_cartera(&e.pool).await {
        Ok(bloqueados) => {
            for (folio, comprometido) in bloqueados {
                tracing::warn!(folio, %comprometido, "mutuo vencido bloqueado por cartera vencida: requiere cobranza o castigo");
            }
        }
        Err(err) => tracing::error!(error = %err.detalle(), "no se pudieron listar mutuos bloqueados"),
    }
    let pendientes = match sofom::puente::contratos_por_liquidar(&e.pool, 500).await {
        Ok(ids) => ids,
        Err(err) => {
            tracing::error!(error = %err.detalle(), "no se pudieron listar mutuos vencidos");
            return;
        }
    };
    for id in pendientes {
        match sofom::puente::liquidar(&e.pool, id, None).await {
            Ok(_) => {}
            // Un ejercicio del plazo sin la tasa de la LIF: el contrato espera
            // (la tasa nunca se supone). Se carga con una migración nueva;
            // DEPLOYMENT.md §10.8, «Next year's withholding rate».
            Err(err) if err.codigo() == "ISR_TASA_NO_PUBLICADA" => tracing::error!(
                contrato = %id,
                error = %err.detalle(),
                "mutuo vencido sin liquidar: falta la tasa de retención de ISR del ejercicio (cargarla con una migración)"
            ),
            Err(err) => {
                tracing::error!(contrato = %id, codigo = err.codigo(), error = %err.detalle(), "no se pudo liquidar el mutuo")
            }
        }
    }
}
