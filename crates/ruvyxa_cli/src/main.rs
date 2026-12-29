//! The Ruvyxa CLI entry point.
//!
//! This file holds the command surface — the clap definitions for every command
//! and flag — and `main`, which normalizes arguments, applies the runtime
//! override, and dispatches. The work each command performs lives in a sibling
//! module.
//!
//! Nothing here should grow an implementation. When a command needs more than
//! dispatch, it belongs next to the other logic of its kind: `build` for the
//! build pipeline, `commands` for the reporting commands, `config` for
//! configuration loading and validation, `runtime_config` for turning args plus
//! config into a runnable server.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use anyhow::Context;
use clap::builder::styling::{AnsiColor, Effects, Styles};
use clap::{Parser, Subcommand, ValueEnum};
use ruvyxa_dev_server::serve;

mod add;
mod analyzer_html;
mod artifact_cache;
#[path = "bench.rs"]
mod benchmark;
mod build;
mod build_output;
mod cli_args;
mod client_bundle;
mod commands;
mod config;
mod deploy_manifest;
mod environment;
mod host_resources;
mod image_optimizer;
mod image_usage;
mod output_audit;
mod prerender;
mod request_config;
mod request_policy;
mod route_types;
mod runtime_config;
mod server_references;
mod site_discovery;
mod start;
mod ui;
mod worker;

// Re-exported crate-wide, not merely imported here: the modules below refer to
// each other through `crate::*`, and a plain `use` would keep those names
// private to this file.
pub(crate) use add::*;
pub(crate) use analyzer_html::*;
pub(crate) use artifact_cache::*;
pub(crate) use benchmark::*;
pub(crate) use build::*;
pub(crate) use build_output::*;
pub(crate) use cli_args::*;
pub(crate) use client_bundle::*;
pub(crate) use commands::*;
pub(crate) use config::*;
pub(crate) use deploy_manifest::*;
pub(crate) use environment::*;
pub(crate) use image_optimizer::{
    ImageOptimizationOptions, ImageOptimizationReport, optimize_public_images,
};
pub(crate) use image_usage::scan_raw_image_usage;
pub(crate) use prerender::*;
pub(crate) use request_policy::request_policy;
pub(crate) use route_types::*;
pub(crate) use runtime_config::*;
pub(crate) use site_discovery::{SiteConfigOptions, resolve_site_url, write_discovery_files};
pub(crate) use start::*;
pub(crate) use ui::*;
pub(crate) use worker::*;

const ASSET_HASH_ALGORITHM: &str = "blake3-256";

#[derive(Debug, Parser)]
#[command(name = "Ruvyxa")]
#[command(bin_name = "Ruvyxa")]
#[command(override_usage = "Ruvyxa <COMMAND>")]
#[command(color = clap::ColorChoice::Auto)]
#[command(styles = cli_styles())]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

/// `--help` styling, mapped role by role onto the palette in
/// [`ruvyxa_tui::theme`] so `ruvyxa --help` and `ruvyxa build` are recognisably
/// the same tool. clap takes `AnsiColor` values rather than escape codes, which
/// is why the palette is restated here instead of imported; each line names the
/// theme role it mirrors, and the two must be changed together. The header
/// mirrors a constant rather than a function because the only heading Ruvyxa
/// prints is the gradient wordmark, and that constant is what it degrades to.
fn cli_styles() -> Styles {
    Styles::styled()
        // theme::HEADING_CODE
        .header(AnsiColor::Magenta.on_default().effects(Effects::BOLD))
        // brand()
        .usage(AnsiColor::Yellow.on_default().effects(Effects::BOLD))
        // accent()
        .literal(AnsiColor::Cyan.on_default().effects(Effects::BOLD))
        // label()
        .placeholder(AnsiColor::BrightBlack.on_default())
        // ok_text()
        .valid(AnsiColor::Green.on_default())
        // alert_text()
        .invalid(AnsiColor::Red.on_default().effects(Effects::BOLD))
        .error(AnsiColor::Red.on_default().effects(Effects::BOLD))
}

#[derive(Debug, Subcommand)]
enum Command {
    #[command(about = "Run the development server with hot reload and route watching")]
    Dev(ServerArgs),
    #[command(about = "Build the application for production output")]
    Build(BuildArgs),
    #[command(about = "Run app-level production readiness checks")]
    Check(ProjectArgs),
    #[command(about = "Serve an existing production build")]
    Start(ServerArgs),
    #[command(about = "Preview an existing production build locally")]
    Preview(ServerArgs),
    #[command(about = "Print the discovered route table")]
    Routes(RoutesArgs),
    #[command(about = "Validate routes, imports, and server/client boundaries")]
    Analyze(AnalyzeArgs),
    #[command(
        about = "Scaffold framework-native forms, data tables, authentication flows, or an axum host"
    )]
    Adds(AddArgs),
    #[command(about = "Check project setup, dependencies, and runtime compatibility")]
    Doctor(DoctorArgs),
    #[command(about = "Remove generated Ruvyxa build output")]
    Clean(ProjectArgs),
    #[command(about = "Inspect one route manifest entry by path")]
    Trace(TraceArgs),
    #[command(about = "Benchmark route discovery, analysis, and production build")]
    Bench(BenchArgs),
    #[command(
        name = "test:parity",
        alias = "parity",
        about = "Compare dev/prod routes and smoke-render page routes"
    )]
    TestParity(ProjectArgs),
}

#[derive(Debug, Clone, Parser)]
struct ProjectArgs {
    #[arg(long, default_value = ".")]
    root: PathBuf,

    /// JavaScript runtime to use (node, bun, or deno); overrides RUVYXA_RUNTIME
    /// and config.runtime.
    #[arg(long, value_enum, ignore_case = true)]
    runtime: Option<CliRuntime>,
}

#[derive(Debug, Clone, Parser)]
struct RoutesArgs {
    #[arg(long, default_value = ".")]
    root: PathBuf,

    /// JavaScript runtime used to evaluate project configuration.
    #[arg(long, value_enum, ignore_case = true)]
    runtime: Option<CliRuntime>,

    /// Emit the route manifest as JSON for editor and automation consumers.
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Clone, Parser)]
struct AnalyzeArgs {
    #[arg(long, default_value = ".")]
    root: PathBuf,

    /// JavaScript runtime used to evaluate project configuration.
    #[arg(long, value_enum, ignore_case = true)]
    runtime: Option<CliRuntime>,

    /// Report format. Auto keeps the existing terminal/pipe behavior.
    #[arg(long, value_enum, ignore_case = true, default_value_t = AnalyzeFormat::Auto)]
    format: AnalyzeFormat,

    /// Write the report to a file instead of standard output.
    #[arg(long)]
    output: Option<PathBuf>,

    /// Build a self-contained interactive HTML bundle report.
    #[arg(long)]
    html: bool,
}

#[derive(Debug, Clone, Parser)]
struct AddArgs {
    /// One or more additive scaffolds to create.
    #[arg(required = true, value_enum, ignore_case = true)]
    templates: Vec<AddTemplate>,

    #[arg(long, default_value = ".")]
    root: PathBuf,

    /// JavaScript runtime used to evaluate project configuration.
    #[arg(long, value_enum, ignore_case = true)]
    runtime: Option<CliRuntime>,

    /// Replace scaffold-owned files that already exist.
    #[arg(long)]
    force: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum AddTemplate {
    Form,
    DataTable,
    /// A Rust binary serving the static build and its own API from one port.
    Axum,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
enum AnalyzeFormat {
    Auto,
    Human,
    Json,
    Sarif,
    Html,
}

#[derive(Debug, Clone, Parser)]
struct DoctorArgs {
    #[arg(long, default_value = ".")]
    root: PathBuf,

    /// Production target to evaluate; overrides config.runtime.
    #[arg(long, value_enum, ignore_case = true)]
    target: Option<BuildTarget>,

    /// Inspect a deploy adapter without materializing its artifacts.
    #[arg(long, value_parser = parse_adapter_name)]
    adapter: Option<String>,

    /// JavaScript runtime used to evaluate configuration and adapters.
    #[arg(long, value_enum, ignore_case = true)]
    runtime: Option<CliRuntime>,

    /// Emit the complete compatibility report as JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Parser)]
struct ServerArgs {
    #[arg(long, default_value = ".")]
    root: PathBuf,

    #[arg(long)]
    host: Option<String>,

    #[arg(long)]
    port: Option<u16>,

    /// JavaScript runtime to use (node, bun, or deno); overrides RUVYXA_RUNTIME
    /// and config.runtime.
    #[arg(long, value_enum, ignore_case = true)]
    runtime: Option<CliRuntime>,
}

#[derive(Debug, Parser)]
struct BuildArgs {
    #[arg(long, default_value = ".")]
    root: PathBuf,

    #[arg(long, value_enum, ignore_case = true)]
    target: Option<BuildTarget>,

    /// Deploy adapter to run without editing ruvyxa.config
    /// (node, bun, static, vercel, netlify, cloudflare, railway,
    /// render, firebase, aws, or any
    /// adapter package name such as @scope/ruvyxa-adapter-deno).
    #[arg(long, value_parser = parse_adapter_name)]
    adapter: Option<String>,

    /// JavaScript runtime to use (node, bun, or deno); overrides RUVYXA_RUNTIME
    /// and config.runtime.
    #[arg(long, value_enum, ignore_case = true)]
    runtime: Option<CliRuntime>,

    /// Build an API-only artifact: no client bundles, page CSS, prerendered
    /// pages, or discovery files. Requires the node or bun target, and fails
    /// when the project contains a page route.
    #[arg(long)]
    server_only: bool,
}

const KNOWN_ADAPTER_NAMES: [&str; 11] = [
    "node",
    "bun",
    "deno",
    "static",
    "vercel",
    "netlify",
    "cloudflare",
    "railway",
    "render",
    "firebase",
    "aws",
];

/// Hosting platforms that identify themselves through build-environment
/// variables. When no adapter is configured, the matching adapter is selected
/// automatically so a fresh project deploys with zero configuration.
const PLATFORM_ADAPTER_ENV: [(&str, &str); 8] = [
    ("VERCEL", "vercel"),
    ("NETLIFY", "netlify"),
    ("CF_PAGES", "cloudflare"),
    // Workers Builds is a different product from Pages and sets its own
    // variable; a build there detected no platform at all.
    ("WORKERS_CI", "cloudflare"),
    ("RAILWAY_PROJECT_ID", "railway"),
    ("RENDER", "render"),
    ("AWS_APP_ID", "aws"),
    ("DENO_DEPLOY", "deno"),
];

fn parse_adapter_name(value: &str) -> Result<String, String> {
    let normalized = value.trim().to_ascii_lowercase();
    if KNOWN_ADAPTER_NAMES.contains(&normalized.as_str()) || is_npm_package_name(&normalized) {
        Ok(normalized)
    } else {
        Err(format!(
            "unknown adapter `{value}`; expected one of {}, or an adapter package name",
            KNOWN_ADAPTER_NAMES.join(", ")
        ))
    }
}

/// Accept anything shaped like an npm package name (optionally scoped) so
/// third-party adapters can be selected from the command line. The JS adapter
/// runner resolves the actual package and reports RUV2203 when missing.
fn is_npm_package_name(value: &str) -> bool {
    fn valid_part(part: &str) -> bool {
        !part.is_empty()
            && !part.starts_with('.')
            && part
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-._~".contains(c))
    }
    match value.strip_prefix('@') {
        Some(rest) => match rest.split_once('/') {
            Some((scope, name)) => valid_part(scope) && valid_part(name),
            None => false,
        },
        None => !value.contains('/') && valid_part(value),
    }
}

/// Detect the hosting platform from build-environment variables. Returns the
/// adapter name and the variable that selected it. `RUVYXA_ADAPTER` overrides
/// platform detection; empty, `0`, and `false` values are ignored.
fn detect_platform_adapter(env: impl Fn(&str) -> Option<String>) -> Option<(String, String)> {
    if let Some(value) = env("RUVYXA_ADAPTER") {
        let name = value.trim().to_ascii_lowercase();
        if !name.is_empty() && parse_adapter_name(&name).is_ok() {
            return Some((name, "RUVYXA_ADAPTER".to_string()));
        }
    }
    for (variable, adapter) in PLATFORM_ADAPTER_ENV {
        if let Some(value) = env(variable) {
            let value = value.trim();
            if !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false") {
                return Some((adapter.to_string(), variable.to_string()));
            }
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
enum BuildTarget {
    Node,
    Bun,
    Deno,
    Edge,
    Static,
}

#[derive(Debug, Parser)]
struct TraceArgs {
    route: String,

    #[arg(long, default_value = ".")]
    root: PathBuf,
}

#[derive(Debug, Parser)]
struct BenchArgs {
    #[arg(long, default_value = ".")]
    root: PathBuf,

    #[arg(long, default_value_t = 3)]
    samples: usize,

    /// JavaScript runtime used by build samples (node, bun, or deno).
    #[arg(long, value_enum, ignore_case = true)]
    runtime: Option<CliRuntime>,

    #[arg(long)]
    json: bool,

    /// Measure isolated cold, warm, and leaf-edit production builds.
    ///
    /// Each sample runs in a disposable project copy with a private cache, so
    /// the benchmark never deletes or warms the application's real cache.
    #[arg(long)]
    baseline: bool,
}

/// The `--root` every command takes.
fn root_mut(command: &mut Command) -> &mut PathBuf {
    match command {
        Command::Dev(args) | Command::Start(args) | Command::Preview(args) => &mut args.root,
        Command::Build(args) => &mut args.root,
        Command::Check(args) | Command::Clean(args) | Command::TestParity(args) => &mut args.root,
        Command::Routes(args) => &mut args.root,
        Command::Analyze(args) => &mut args.root,
        Command::Adds(args) => &mut args.root,
        Command::Doctor(args) => &mut args.root,
        Command::Trace(args) => &mut args.root,
        Command::Bench(args) => &mut args.root,
    }
}

/// The project root, resolved when it was written through a link, a Windows
/// short name (`C:\Users\RUNNER~1`), or another case.
///
/// Module resolvers answer with resolved paths and a module is identified by its
/// path, so a root spelled any other way gave one file two identities: a bundle
/// held React twice and every hook in it threw. An already resolved root is kept
/// as written, so the default is still reported as `.`.
fn one_spelling(root: &Path) -> PathBuf {
    let resolved = ruvyxa_diagnostics::normalized_canonical_path(root);
    match std::path::absolute(root) {
        // Compared as text: `Path` equality ignores the separators and `.`
        // components that also make two keys out of one directory.
        Ok(absolute) if absolute.as_os_str() != resolved.as_os_str() => resolved,
        _ => root.to_path_buf(),
    }
}

/// End quietly when the reader of our output goes away.
///
/// `ruvyxa routes | head -3` is an ordinary thing to type, and it used to end in
/// a panic: `head` exits after three lines, the next `println!` fails, and
/// Rust's macro panics on a failed write. The message names `stdout` and a
/// broken pipe, which reads like a bug in the command rather than like the
/// pipeline working exactly as intended.
///
/// This is a process-level policy rather than 87 edited call sites. There are 64
/// `println!`s in this crate and 23 more in `ruvyxa_dev_server`, and a closing
/// pipe is felt by whichever one prints next, so guarding a few of them moves
/// the panic rather than removing it. `ruvyxa_tui` already routes its own seven
/// through a writer that treats `BrokenPipe` as the end of the work; this
/// covers everything that does not.
///
/// Rust ignores `SIGPIPE` at startup precisely so a write returns `EPIPE` and
/// the program can decide. This decides: restore the default, and the process is
/// terminated by the signal before the failed write can panic — which is what
/// every other tool in a pipeline does. There is nothing to flush at that point,
/// because the thing that would have read it is gone.
///
/// Windows has no `SIGPIPE`. A closed pipe surfaces as an ordinary write error
/// there, and a panic hook matching on a message std does not promise would be
/// worse than the panic. Left as it is, and said so here rather than implied by
/// a `cfg` with no comment.
fn quiet_on_a_closed_pipe() {
    #[cfg(unix)]
    // SAFETY: `signal` with `SIG_DFL` restores the platform default for a signal
    // this process has not installed a handler for, before any thread is spawned.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "warn".into()),
        )
        .without_time()
        .with_target(false)
        // Warnings are the one part of the output that was not asking
        // `ruvyxa_tui` whether colour was wanted. `fmt()` turns ANSI on by
        // default and consults neither the terminal nor `NO_COLOR`, so
        // `ruvyxa build > log` recorded a literal escape sequence in front of
        // every warning while every other line in the same file was plain.
        .with_ansi(ruvyxa_tui::capabilities().color)
        // And they were going to stdout, which is where `--json` writes its
        // report. One warning during `ruvyxa bench --json` put ` WARN ...`
        // ahead of the opening bracket and the output stopped parsing as JSON
        // at the first character. Every machine-readable mode in this CLI
        // shares that stream, so diagnostics belong on the other one — the same
        // split `ruvyxa_tui::progress` already keeps for animation frames:
        // results on stdout, everything transient beside them on stderr.
        .with_writer(std::io::stderr)
        .init();

    quiet_on_a_closed_pipe();

    let mut cli = Cli::parse_from(normalized_cli_args(std::env::args_os()));
    let root = root_mut(&mut cli.command);
    *root = one_spelling(root);

    set_cli_runtime_override(command_runtime(&cli.command));

    match cli.command {
        Command::Dev(args) => {
            let config = load_project_config(&args.root)?;
            serve(dev_server_config(&args, &config)?)
                .await
                .context("dev server failed")?;
        }
        Command::Build(args) => build(args).await.context("build failed")?,
        Command::Check(args) => check(args).await.context("check failed")?,
        Command::Start(args) | Command::Preview(args) => {
            start(args).await.context("production server failed")?;
        }
        Command::Routes(args) => print_routes(args).context("route discovery failed")?,
        Command::Analyze(args) => analyze(args).context("analyze failed")?,
        Command::Adds(args) => scaffold_add(args).context("scaffold failed")?,
        Command::Doctor(args) => doctor(args).context("doctor failed")?,
        Command::Clean(args) => clean(args).context("clean failed")?,
        Command::Trace(args) => trace(args).context("trace failed")?,
        Command::Bench(args) => bench(args).await.context("benchmark failed")?,
        Command::TestParity(args) => test_parity(args).await.context("parity test failed")?,
    }

    Ok(())
}

#[cfg(test)]
mod tests;
