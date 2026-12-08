//! The engine plugin every app module runs on (README: "The engine plugin").
//!
//! Javy 9.1.0's default plugin, the same configuration and the same import
//! namespace, so a module compiles and links exactly as it did against the
//! plugin `javy emit-plugin` makes; plus the runtime's native helpers, which
//! the guest uses when they are there (`guest/runtime.js`):
//!
//! - `__rows(rows, names, kinds)`: node-pg's row objects, built in compiled
//!   code from the data service's rows (`rows.rs`).
//! - QuickJS's own collection rule, which Javy's configuration leaves off:
//!   garbage that refers to itself (Express's request and response, most app
//!   objects) is freed once QuickJS's heap passes 1.5 times what the last
//!   collection left, so a warm instance's memory stops growing with it
//!   (`config`; README: "Warm instances").
//! - A prelude evaluated here, so `javy init-plugin`'s snapshot holds it
//!   loaded and every instance starts with it (README: "Intl"). Built twice:
//!   the engine every app gets has localeCompare in Node's order and no
//!   `Intl` (`intl/base.js`); with the `intl` feature, the engine for apps
//!   whose code names `Intl` or a `toLocale…String` method also has FormatJS
//!   and the CLDR data of `intl/locales.txt` (`intl/main.js`), and its own
//!   import namespace.
//!
//! A module built against other plugins is refused by the runner (the two
//! plugins' hash is the engine id every module records), so a change here
//! makes every module be built again, as an engine upgrade does.

use std::io::{self, Read};

use javy_plugin_api::javy::Runtime;
use javy_plugin_api::javy::quickjs::prelude::Func;
use javy_plugin_api::{Config, import_namespace};

use crate::shared_config::SharedConfig;

mod rows;
mod shared_config;

// The engine without Intl keeps Javy's default namespace; the one with Intl
// has its own, so a module's imports name the engine it was built against
// (the runner links it to that one).
#[cfg(not(feature = "intl"))]
import_namespace!("javy-default-plugin-v4");
#[cfg(feature = "intl")]
import_namespace!("usernode-intl-plugin-v1");

// Javy's default plugin's own configuration, with QuickJS's collection
// trigger on: Javy sets it to usize::MAX, so QuickJS never collects by itself.
// 256 KiB is QuickJS's own first threshold; after each collection QuickJS
// sets the next at 1.5 times what is left. It counts real sizes because it
// allocates through Rust's allocator (Cargo.toml, rquickjs-core).
fn config() -> Config {
    // Read shared config JSON in from stdin (`javy init-plugin` runs this).
    let mut config = Config::default();
    config
        .text_encoding(true)
        .javy_stream_io(true)
        .simd_json_builtins(true)
        .gc_threshold(256 * 1024);

    let mut config_bytes = vec![];
    let shared_config = match io::stdin().read_to_end(&mut config_bytes) {
        Ok(0) => None,
        Ok(_) => Some(SharedConfig::parse_from_json(&config_bytes).unwrap()),
        Err(e) => panic!("Error reading from stdin: {e}"),
    };
    if let Some(shared_config) = shared_config {
        shared_config.apply_to_config(&mut config);
    }
    config
}

// The engine's prelude (README: "Intl"), bundled by `intl/build.sh` into
// `prelude/` beside this crate's manifest (Dockerfile.runner puts it there).
#[cfg(not(feature = "intl"))]
const PRELUDE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/prelude/base.js"));
#[cfg(feature = "intl")]
const PRELUDE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/prelude/intl.js"));

fn modify_runtime(runtime: Runtime) -> Runtime {
    runtime.context().with(|ctx| {
        ctx.globals()
            .set("__rows", Func::from(rows::native_rows))
            .expect("defining __rows");
        if ctx.eval::<(), _>(PRELUDE).is_err() {
            let caught = ctx.catch();
            let why = caught
                .as_exception()
                .map(|e| format!("{} {}", e.message().unwrap_or_default(), e.stack().unwrap_or_default()))
                .unwrap_or_else(|| format!("{caught:?}"));
            panic!("loading the prelude: {why}");
        }
        // What loading left unreachable is freed before the snapshot
        // (Javy's configuration never runs the collector).
        ctx.run_gc();
    });
    runtime
}

#[unsafe(export_name = "initialize-runtime")]
fn initialize_runtime() {
    javy_plugin_api::initialize_runtime(config, modify_runtime).unwrap();
}
