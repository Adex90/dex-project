//! La contraseña inicial de un operador (riesgo 15).
//!
//! Quien eligió la contraseña de una cuenta aprovisionada (el arranque o el
//! DBA) no es quien la va a usar: hasta que el operador la cambie, no escribe
//! nada fuera de `/auth/*`. Sin columnas nuevas, con dos hechos que la base de
//! datos ya guarda y que nadie puede reescribir:
//!
//! - **Aprovisionada:** la cuenta nació `VERIFICADO`. El registro por la API no
//!   puede fijar el estatus KYC (0006): quien se registra nace `PENDIENTE`, y
//!   si llega a `VERIFICADO` es con un paso en `kyc.kyc_historial`. Un operador
//!   que se registró con su propia contraseña y el DBA promovió (DEPLOYMENT.md
//!   §10.3) no está aquí.
//! - **Sin cambiarla:** la bitácora no tiene `CONTRASENA_CAMBIADA` ni
//!   `CONTRASENA_RESTABLECIDA`.

use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    db::{self, Rol},
    error::AppResult,
};

/// Si esa cuenta todavía usa la contraseña con la que la aprovisionaron.
pub async fn pendiente(pool: &PgPool, cliente_id: Uuid) -> AppResult<bool> {
    let mut tx = db::begin_lectura(pool, Rol::Kyc).await?;
    // El primer paso del historial dice de dónde salió; sin pasos, está como nació.
    let aprovisionada: bool = sqlx::query_scalar(
        "SELECT coalesce( \
            (SELECT estado_anterior = 'VERIFICADO' FROM kyc.kyc_historial WHERE cliente_id = $1 ORDER BY id LIMIT 1), \
            (SELECT estado_kyc = 'VERIFICADO' FROM kyc.kyc_perfiles WHERE cliente_id = $1), \
            false)",
    )
    .bind(cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    if !aprovisionada {
        return Ok(false);
    }
    // La bitácora solo la lee el dueño de cada renglón (RLS).
    let mut tx = db::begin_lectura_cliente(pool, cliente_id).await?;
    let cambiada: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM kyc.eventos_autenticacion \
          WHERE cliente_id = $1 AND evento IN ('CONTRASENA_CAMBIADA', 'CONTRASENA_RESTABLECIDA'))",
    )
    .bind(cliente_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(!cambiada)
}
