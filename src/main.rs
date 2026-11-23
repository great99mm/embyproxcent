use anyhow::Result;
use clap::{Parser, Subcommand};
use emby_proxy::{
    cert,
    config::{Config, EXAMPLE, atomic},
    logfile, proxy,
    service::Service,
};
use std::{path::PathBuf, sync::Arc};

#[derive(Parser)]
#[command(version, about = "Emby HTTPS 反向代理与媒体后端代理")]
struct Cli {
    #[arg(short = 'c', long, global = true)]
    config: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Action>,
}
#[derive(Subcommand)]
enum Action {
    /// 启动 HTTPS 代理
    Run,
    /// 写入示例配置
    Init {
        #[arg(long)]
        force: bool,
    },
    /// 校验配置
    Check,
    /// 查询和更新证书
    Cert {
        #[command(subcommand)]
        command: Cert,
    },
    /// 管理 systemd 或 OpenRC 服务
    Service {
        #[command(subcommand)]
        command: Service,
    },
}
#[derive(Subcommand)]
enum Cert {
    Status,
    Renew {
        #[arg(long)]
        force: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    cert::install_provider();
    let cli = Cli::parse();
    let path = cli.config.unwrap_or_else(|| {
        if matches!(cli.command, Some(Action::Service { .. })) {
            "/etc/emby-proxy/config.toml".into()
        } else {
            "config.toml".into()
        }
    });
    match cli.command.unwrap_or(Action::Run) {
        Action::Init { force } => {
            atomic(&path, EXAMPLE.as_bytes(), force)?;
            println!("已写入 {}", path.display());
        }
        Action::Check => {
            Config::load(&path)?;
            println!("配置有效");
        }
        Action::Service { command } => command.execute(&path)?,
        Action::Cert { command } => {
            let c = Config::load(&path)?;
            tracing_subscriber::fmt()
                .with_writer(std::io::stderr)
                .with_max_level(c.log.level.parse::<tracing::Level>()?)
                .init();
            let cert = match command {
                Cert::Status => cert::read(&c)?,
                Cert::Renew { force } => cert::renew(&c, force).await?,
            };
            println!("证书有效，剩余 {} 天", cert.remaining / 86400);
        }
        Action::Run => {
            let c = Arc::new(Config::load(&path)?);
            logfile::init(&c.log)?;
            let listener = tokio::net::TcpListener::bind(c.server.listen).await?;
            let p = Arc::new(proxy::Proxy::new(c.clone())?);
            let tls = cert::acceptor(c).await?;
            proxy::serve(listener, tls, p).await?;
        }
    }
    Ok(())
}
