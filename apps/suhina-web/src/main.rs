// SPDX-License-Identifier: GPL-3.0-or-later
//! Suhina in the browser, for Playground (patches/ableton-live.yaml in github.com/daijro/openplayground): the
//! desktop window (crates/ui) on the page's canvas, playing through the browser's audio.

#[cfg(target_arch = "wasm32")]
mod audio;
#[cfg(target_arch = "wasm32")]
mod web;

fn main() {
    #[cfg(target_arch = "wasm32")]
    web::start();
}
