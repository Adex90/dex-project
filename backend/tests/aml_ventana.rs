//! Lo que la consola de cumplimiento da por hecho al mostrar una evaluación:
//! `ventana` (las 24 h) se lee antes de registrar el movimiento, así que no
//! incluye la operación evaluada, y `monto_patron` sí la incluye. La consola
//! suma la operación a la ventana para mostrarla (frontend/src/lib/aml.ts,
//! `windowWithOperation`); si el motor cambiara, sumaría dos veces.

mod comun;

use comun::*;
use rust_decimal::Decimal;
use sqlx::PgPool;

#[sqlx::test(migrations = "../migrations")]
async fn la_ventana_no_incluye_la_operacion_evaluada(pool: PgPool) {
    let cfg = preparar(&pool).await;
    let ana = cliente(&pool, &cfg, "Ana").await;
    for monto in ["4800000", "125430.55", "990.10"] {
        depositar(&pool, &cfg, ana.cuenta_ifpe.id, monto).await;
    }

    let filas: Vec<(Decimal, i64, Decimal, Decimal)> = sqlx::query_as(
        "SELECT monto, (factores -> 'ventana' ->> 'entradas_n')::bigint, \
                (factores -> 'ventana' ->> 'entradas_monto')::numeric, (factores ->> 'monto_patron')::numeric \
           FROM aml.evaluaciones WHERE cliente_id = $1 ORDER BY creado_en, id",
    )
    .bind(ana.cliente.id)
    .fetch_all(&pool)
    .await
    .unwrap();

    let esperadas = [("4800000", 0, "0"), ("125430.55", 1, "4800000"), ("990.10", 2, "4925430.55")];
    assert_eq!(filas.len(), esperadas.len(), "{filas:?}");
    for ((monto, entradas_n, entradas, patron), (m, n, previas)) in filas.iter().zip(esperadas) {
        assert_eq!((monto, *entradas_n, entradas), (&d(m), n, &d(previas)), "{filas:?}");
        // Sin un patrón de estructuración, los fondos del patrón son la propia operación.
        assert_eq!(patron, &d(m), "{filas:?}");
    }
}
