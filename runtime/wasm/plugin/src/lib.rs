//! The engine plugin every app module runs on (README: "The engine plugin").
//!
//! Javy 9.1.0's default plugin, the same configuration and the same import
//! namespace, so a module compiles and links exactly as it did against the
//! plugin `javy emit-plugin` makes; plus the runtime's native helpers, which
//! the guest uses when they are there (`guest/runtime.js`):
//!
//! - `__rows(rows, names, kinds)`: node-pg's row objects, built in compiled
//!   code from the data service's rows (`rows.rs`).
//!
//! A module built against another plugin is refused by the runner (the
//! plugin's hash is the engine id every module records), so a change here
//! makes every module be built again, as an engine upgrade does.

use std::io::{self, Read};

use javy_plugin_api::javy::Runtime;
use javy_plugin_api::javy::quickjs::prelude::Func;
use javy_plugin_api::{Config, import_namespace};

use crate::shared_config::SharedConfig;

mod rows;
mod shared_config;

import_namespace!("javy-default-plugin-v4");

// Javy's default plugin's own configuration, unchanged.
fn config() -> Config {
    // Read shared config JSON in from stdin (`javy init-plugin` runs this).
    let mut config = Config::default();
    config
        .text_encoding(true)
        .javy_stream_io(true)
        .simd_json_builtins(true);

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

fn modify_runtime(runtime: Runtime) -> Runtime {
    runtime.context().with(|ctx| {
        ctx.globals()
            .set("__rows", Func::from(rows::native_rows))
            .expect("defining __rows");
    });
    runtime
}

#[unsafe(export_name = "initialize-runtime")]
fn initialize_runtime() {
    javy_plugin_api::initialize_runtime(config, modify_runtime).unwrap();
}
