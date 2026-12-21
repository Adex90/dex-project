//! `stp-relay`: ver la documentación de la biblioteca y [`stp_relay::cli::USO`].

use std::{io::IsTerminal, process::ExitCode};

use anyhow::Context;
use stp_relay::{
    cli::{self, Comando},
    config::Config,
    redes::Permitidas,
    servidor::{self, Escuchas},
};
use tokio::{
    net::TcpListener,
    signal::unix::{signal, SignalKind},
};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    match cli::interpretar(&args) {
        Err(e) => {
            eprintln!("{e}\n\n{}", cli::USO);
            ExitCode::from(2)
        }
        Ok(Comando::Ayuda) => {
            println!("{}", cli::USO);
            ExitCode::SUCCESS
        }
        Ok(Comando::Version) => {
            println!("stp-relay {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Ok(Comando::Salud(ruta)) => cli::salud(ruta),
        Ok(Comando::Servir) => match servir() {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("Error: {e:?}");
                ExitCode::FAILURE
            }
        },
    }
}

fn servir() -> anyhow::Result<()> {
    let config = Config::desde_entorno()?;
    // ANSI solo en una terminal: en un contenedor la salida va a un colector.
    tracing_subscriber::fmt().with_max_level(config.nivel).with_ansi(std::io::stdout().is_terminal()).init();
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("no se pudo crear el runtime de tokio")?
        .block_on(atender(config))
}

async fn atender(config: Config) -> anyhow::Result<()> {
    let (mut terminar, mut interrumpir) = (signal(SignalKind::terminate())?, signal(SignalKind::interrupt())?);
    let escuchar = |direccion| async move {
        TcpListener::bind(direccion).await.with_context(|| format!("no se pudo escuchar en {direccion}"))
    };
    let escuchas = Escuchas { notificaciones: escuchar(config.escucha).await?, salud: escuchar(config.salud).await? };
    if config.modo_demo {
        tracing::warn!("MODO_DEMO activo: no usar en producción");
    }
    match &config.origenes.permitidas {
        Permitidas::Redes(redes) => tracing::info!(redes = redes.len(), "orígenes permitidos"),
        Permitidas::SoloPrivadas => tracing::warn!("sin STP_RELAY_ALLOWED_CIDRS: solo se admiten redes privadas"),
    }
    tracing::info!(
        escucha = %escuchas.notificaciones.local_addr()?,
        salud = %escuchas.salud.local_addr()?,
        backend = %config.destino,
        proxies = config.origenes.proxies.len(),
        tls = config.tls.is_some(),
        mtls = config.tls.as_ref().is_some_and(|t| t.mutuo),
        "relay de STP listo"
    );
    let apagado = async move {
        tokio::select! {
            _ = terminar.recv() => {}
            _ = interrumpir.recv() => {}
        }
        tracing::info!("apagando de forma ordenada");
    };
    servidor::servir(escuchas, config, apagado).await;
    Ok(())
}
