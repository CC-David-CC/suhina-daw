//! Suhina's browser canvas, audio and workspace Files integration.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};

use eframe::egui;
use suhina_engine::model::LaneData;
use suhina_playground::std::fs;
use suhina_session::{ProjectId, Session};
use suhina_ui::interaction::pick::PickField;
use suhina_ui::settings::Settings;
use suhina_ui::settings::keymap::Keymap;
use suhina_ui::settings::settings_view::About;
use suhina_ui::{App, NewProject, OpenAs, Status};
use wasm_bindgen::{JsCast as _, JsValue, closure::Closure};

const SETTINGS_KEY: &str = "suhina.settings";
const KEYMAP_KEY: &str = "suhina.keymap";
const PROJECTS: &str = "/Suhina/Projects";
const TEMPLATES: &str = "/Suhina/Templates";
/// Where dropped files are kept.
const DROPS: &str = "/Suhina/Dropped";
/// The project types Suhina opens.
const TYPES: [&str; 2] = ["suhina", "als"];

thread_local! {
    static CTX: std::cell::OnceCell<egui::Context> = const { std::cell::OnceCell::new() };
    /// Files that came in from Playground (Open, "Open in Suhina"), with how to open them, for the next frame.
    static OPENED: RefCell<Vec<(PathBuf, OpenAs)>> = const { RefCell::new(Vec::new()) };
    /// A project selected in the File menu's workspace picker.
    static PICKED_PROJECT: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
    /// A folder selected through the workspace picker.
    static SAVE_FOLDER: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
    /// Dropped files whose bytes are in memory now, for the next frame.
    static DROPPED: RefCell<Vec<PathBuf>> = const { RefCell::new(Vec::new()) };
}

pub fn repaint() {
    CTX.with(|c| c.get().map(egui::Context::request_repaint));
}

fn get(o: &JsValue, k: &str) -> JsValue {
    js_sys::Reflect::get(o, &k.into()).unwrap_or(JsValue::UNDEFINED)
}

fn api() -> Option<JsValue> {
    Some(get(&js_sys::global(), "playgroundFiles")).filter(JsValue::is_object)
}

/// `playgroundFiles[method](...args)`; None when the page has none or it threw.
fn call(method: &str, args: &[JsValue]) -> Option<JsValue> {
    let api = api()?;
    let f = get(&api, method).dyn_into::<js_sys::Function>().ok()?;
    f.apply(&api, &args.iter().collect::<js_sys::Array>()).ok()
}

async fn wait(v: Option<JsValue>) -> Option<JsValue> {
    let promise = v?.dyn_into::<js_sys::Promise>().ok()?;
    wasm_bindgen_futures::JsFuture::from(promise).await.ok().filter(|value| !value.is_null() && !value.is_undefined())
}

fn storage() -> Option<web_sys::Storage> {
    web_sys::window()?.local_storage().ok().flatten()
}

fn settings_key(key: &str) -> String {
    let scope = api().and_then(|api| get(&api, "scope").as_string());
    scope.map_or_else(|| key.to_owned(), |scope| format!("{key}:{scope}"))
}

fn stored(key: &str) -> Option<String> {
    storage()?.get_item(&settings_key(key)).ok().flatten()
}

fn store(key: &str, text: &str) {
    if let Some(s) = storage() {
        let _ = s.set_item(&settings_key(key), text);
    }
}

/// Whether `path` names a project Suhina opens.
fn is_project(path: &Path) -> bool {
    path.extension().is_some_and(|e| TYPES.iter().any(|t| e.eq_ignore_ascii_case(t)))
}

/// The audio referenced inside a project's own folder. Workspace reads stay within this folder.
fn media_paths(session: &Session, folder: &Path) -> BTreeSet<PathBuf> {
    let project = session.project();
    let samplers = suhina_media::sampler_devices(project)
        .into_iter()
        .filter_map(|device| Some((device.sample_file()?, device.sample_absolute_file())));
    let clips = project.contents.iter().flat_map(|content| &content.lanes).filter_map(|lane| match &lane.data {
        LaneData::Audio(region) if !region.file.is_empty() => {
            Some((region.file.as_str(), region.absolute_file.as_deref()))
        }
        _ => None,
    });
    samplers
        .chain(clips)
        .flat_map(|(file, absolute)| [Some(file), absolute].into_iter().flatten())
        .filter_map(|file| {
            let path = Path::new(file);
            if path.components().any(|part| matches!(part, Component::ParentDir | Component::Prefix(_))) {
                return None;
            }
            let path = folder.join(path);
            (path.starts_with(folder) && path != folder).then_some(path)
        })
        .collect()
}

async fn bring_in(file: &JsValue) -> Option<PathBuf> {
    let name = get(file, "name").as_string()?;
    let bytes = js_sys::Uint8Array::new(&get(file, "bytes")).to_vec();
    let path = get(file, "path")
        .as_string()
        .and_then(|path| path.strip_prefix("browser:").map(PathBuf::from))
        .unwrap_or_else(|| Path::new("/Suhina/Opened").join(&name));
    fs::put(&path, bytes);
    if is_project(&path)
        && let Some(folder) = path.parent()
        && let Ok((session, _)) = Session::open(&path)
    {
        for media in media_paths(&session, folder) {
            let target = JsValue::from(format!("browser:{}", media.display()));
            if let Some(bytes) = wait(call("read", &[target])).await {
                fs::put(&media, js_sys::Uint8Array::new(&bytes).to_vec());
            } else {
                fs::forget(&media);
            }
        }
    }
    Some(path)
}

fn take_in(file: JsValue) {
    wasm_bindgen_futures::spawn_local(async move {
        if let Some(path) = bring_in(&file).await {
            OPENED.with_borrow_mut(|o| o.push((path, OpenAs::NewTab)));
            repaint();
        }
    });
}

/// File › Open…: Playground's Open dialog.
fn pick_project() {
    let types = js_sys::Array::new();
    for t in TYPES {
        types.push(&t.into());
    }
    let options = js_sys::Object::new();
    let _ = js_sys::Reflect::set(&options, &"types".into(), &types);
    let asked = call("open", &[options.into()]);
    wasm_bindgen_futures::spawn_local(async move {
        let Some(picked) = wait(asked).await.filter(|p| !p.is_null() && !p.is_undefined()) else { return };
        if let Some(file) = js_sys::Array::from(&picked).iter().next()
            && let Some(path) = bring_in(&file).await
        {
            PICKED_PROJECT.with_borrow_mut(|slot| *slot = Some(path));
            repaint();
        }
    });
}

/// A dropped file, in memory.
#[derive(Debug)]
struct InMemory(PathBuf);

impl egui::DroppedFile for InMemory {
    fn path(&self) -> &Path {
        &self.0
    }
    fn bytes_async(&self) -> std::pin::Pin<Box<dyn Future<Output = Result<Vec<u8>, String>> + '_>> {
        let bytes = fs::read(&self.0).map_err(|e| e.to_string());
        Box::pin(async move { bytes })
    }
}

/// `session`'s project playing on the browser's audio, stopped.
fn play(session: &Session) -> Result<suhina_session::audio::Opened, String> {
    use suhina_session::audio::{AudioSystem as _, OutputChoice};
    crate::audio::WebOutput.open(
        session.project(),
        session.audio(),
        session.device_assets(),
        &OutputChoice::default(),
        None,
    )
}

type ProjectBindings = (Option<ProjectId>, Vec<(ProjectId, Option<PathBuf>)>);

pub struct Web {
    pub app: App,
    unsaved: Option<bool>,
    started: bool,
    bindings: Option<ProjectBindings>,
}

impl Web {
    fn new(cc: &eframe::CreationContext<'_>) -> Self {
        CTX.with(|c| c.set(cc.egui_ctx.clone()).ok());
        suhina_ui::kit::theme::install(&cc.egui_ctx);
        let mut app = App::new();
        app.set_about(About {
            host_manages_updates: api().is_some_and(|files| get(&files, "workspace").as_bool() == Some(true)),
            ..Default::default()
        });
        app.projects_mut().set_audio_system(std::sync::Arc::new(crate::audio::WebOutput));
        let (settings, mut warnings) =
            stored(SETTINGS_KEY).map_or_else(|| (Settings::default(), Vec::new()), |t| Settings::from_text(&t));
        let (keymap, keymap_warnings) =
            stored(KEYMAP_KEY).map_or_else(|| (Keymap::default(), Vec::new()), |t| Keymap::from_json(&t));
        warnings.extend(keymap_warnings);
        app.projects_mut().set_output_choice(settings.output_choice());
        app.set_default_folders(PROJECTS.into(), TEMPLATES.into());
        let _ = fs::create_dir_all(PROJECTS);
        let _ = fs::create_dir_all(TEMPLATES);
        app.set_settings(&cc.egui_ctx, settings);
        app.set_keymap(keymap);
        if api().is_some_and(|files| get(&files, "workspace").as_bool() == Some(true)) {
            app.projects_mut().use_workspace_backups(PROJECTS.into());
        }
        if let Some(warning) = warnings.first() {
            app.set_status(Status::Hint(warning.clone()));
        }
        Self { app, unsaved: None, started: false, bindings: None }
    }

    /// The demo project, the first time a frame runs.
    fn start(&mut self) {
        let session = Session::new(suhina_ui::demo::demo_project());
        self.show_session(session, Vec::new(), OpenAs::NewTab);
    }

    fn open(&mut self, path: &Path, how: OpenAs) {
        match Session::open(path) {
            Ok((session, warnings)) => self.show_session(session, warnings, how),
            Err(e) => self.app.set_status(Status::Error(String::from(e))),
        }
    }

    /// Decodes a session's audio, starts it playing (stopped) and shows it (the desktop app's `show_session`).
    fn show_session(&mut self, mut session: Session, mut warnings: Vec<String>, how: OpenAs) {
        let folder = session.audio_folder().map_or_else(|| PathBuf::from("/"), Path::to_path_buf);
        let (audio, audio_warnings) = suhina_media::load_project_audio(session.project(), &folder);
        warnings.extend(audio_warnings);
        let waveforms = suhina_ui::kit::waveform::from_pool(&audio);
        session.set_audio(audio);
        self.app.projects_mut().close_preview_output();
        match play(&session) {
            Ok(opened) => session.attach_player(opened.player),
            Err(e) => warnings.push(format!("no audio output: {e}")),
        }
        if self.app.open_project(session, &warnings, how).is_some() {
            self.app.set_waveforms(waveforms);
        }
        let _closed = self.app.take_closed();
    }

    /// After the window's frame: what it asked of the app, and what it wrote, to Files.
    fn after(&mut self) {
        for (path, how) in OPENED.take() {
            if is_project(&path) {
                self.open(&path, how);
            } else {
                // A sample or MIDI file: a clip in the first scene, on a track of its own.
                let paths = serde_json::json!({ "paths": [path.display().to_string()], "scene": 1 });
                self.app.run(&suhina_ui::kit::widgets::Action::new("clip.addFiles", paths));
            }
        }
        if let Some(path) = PICKED_PROJECT.take() {
            self.app.set_picked(PickField::OpenProject, path);
        }
        if let Some((path, how)) = self.app.take_open_request() {
            self.open(&path, how);
        }
        if let Some(new) = self.app.take_new_request() {
            let made = match new {
                NewProject::Blank { returns } => {
                    Ok((Session::new(suhina_session::blank_project_with(returns)), Vec::new()))
                }
                NewProject::Template(path) => Session::from_template(&path, None),
            };
            match made {
                Ok((session, warnings)) => self.show_session(session, warnings, OpenAs::NewTab),
                Err(e) => self.app.set_status(Status::Error(String::from(e))),
            }
        }
        let _ = self.app.take_recovery_request();
        let _ = self.app.take_reveal_request();
        let saved = self.app.take_saved_path();
        let _ = self.app.take_forget_request();
        if let Some(folder) = SAVE_FOLDER.take() {
            self.app.set_picked(PickField::SaveFolder, folder);
        }
        if let Some(request) = self.app.take_pick_request() {
            match request.field {
                PickField::OpenProject => pick_project(),
                PickField::SaveFolder => {
                    let asked = call("pickFolder", &[]);
                    wasm_bindgen_futures::spawn_local(async move {
                        if let Some(folder) = wait(asked).await.and_then(|path| path.as_string()) {
                            SAVE_FOLDER.with_borrow_mut(|slot| *slot = Some(folder.into()));
                            repaint();
                        }
                    });
                }
                _ => {}
            }
        }
        if self.app.take_lists_wanted().is_some() {
            self.app.set_project_lists(Vec::new(), Vec::new());
        }
        let _closed = self.app.take_closed();
        if let Some(id) = self.app.take_player_request() {
            match self.app.projects().get(id).map(play) {
                Some(Ok(opened)) => self.app.attach_player(id, opened.player),
                Some(Err(e)) => self.app.set_status(Status::Error(format!("no audio output: {e}"))),
                None => {}
            }
        }
        if let Some(settings) = self.app.take_changed_settings() {
            store(SETTINGS_KEY, &settings.to_text());
        }
        if let Some(keymap) = self.app.take_changed_keymap() {
            store(KEYMAP_KEY, &keymap.to_json());
        }
        let _ = self.app.take_theme_actions();
        for snapshot in self.app.projects_mut().take_workspace_backups() {
            let source = snapshot.source().map_or(JsValue::NULL, |path| format!("browser:{}", path.display()).into());
            let bytes = js_sys::Uint8Array::from(snapshot.bytes().as_slice());
            let receipt =
                call("recovery", &[snapshot.project().0.into(), source, bytes.into(), snapshot.clean_up().into()]);
            wasm_bindgen_futures::spawn_local(async move {
                let path = wait(receipt).await.and_then(|value| value.as_string());
                let result = path
                    .as_deref()
                    .and_then(|path| path.strip_prefix("browser:"))
                    .filter(|path| path.starts_with('/') && path.ends_with(".suhina"))
                    .map(PathBuf::from)
                    .ok_or_else(|| "Files could not confirm a recovery copy. Save As to keep your work.".to_string());
                snapshot.finish(result);
                repaint();
            });
        }
        let changes = js_sys::Array::new();
        for path in fs::changes() {
            if let Ok(bytes) = fs::read(&path) {
                let file = js_sys::Array::new();
                file.push(&JsValue::from(format!("browser:{}", path.display())));
                file.push(&js_sys::Uint8Array::from(bytes.as_slice()));
                changes.push(&file);
            }
        }
        let projects = self.app.projects();
        let active = projects.active();
        let project_id = |id: Option<ProjectId>| id.map_or(JsValue::NULL, |id| id.0.into());
        if changes.length() > 0 {
            let writer = if saved
                .as_deref()
                .is_some_and(|path| active.and_then(|id| projects.get(id)).and_then(Session::source) != Some(path))
            {
                self.bindings.as_ref().and_then(|bindings| bindings.0)
            } else {
                active
            };
            let saved = saved.map_or(JsValue::NULL, |path| format!("browser:{}", path.display()).into());
            call("commit", &[changes.into(), project_id(writer), saved]);
        }

        let paths = projects
            .ids()
            .into_iter()
            .map(|id| (id, projects.get(id).and_then(Session::source).map(Path::to_path_buf)))
            .collect();
        let bindings = (active, paths);
        if self.bindings.as_ref() != Some(&bindings) {
            let paths = js_sys::Array::new();
            for (id, source) in &bindings.1 {
                let entry = js_sys::Array::new();
                entry.push(&id.0.into());
                let source = source.as_ref().map_or(JsValue::NULL, |path| format!("browser:{}", path.display()).into());
                entry.push(&source);
                paths.push(&entry);
            }
            call("projects", &[project_id(active), paths.into()]);
            self.bindings = Some(bindings);
        }
        let unsaved = projects.ids().into_iter().any(|id| projects.get(id).is_some_and(Session::has_unsaved_changes));
        if self.unsaved.replace(unsaved) != Some(unsaved) {
            call("setUnsaved", &[unsaved.into()]);
        }
    }
}

impl eframe::App for Web {
    fn raw_input_hook(&mut self, _: &egui::Context, raw_input: &mut egui::RawInput) {
        // Browsers keep audio off until the person does something on the page.
        if raw_input.events.iter().any(|e| {
            matches!(e, egui::Event::PointerButton { pressed: true, .. } | egui::Event::Key { pressed: true, .. })
        }) {
            crate::audio::resume();
        }
        // A dropped file is only a name on the web: once its bytes are in memory at /Suhina/Dropped/<name>, a later
        // frame drops that file instead, as the desktop window gets it.
        raw_input.dropped_files.extend(DROPPED.take().into_iter().map(|p| std::sync::Arc::new(InMemory(p)) as _));
        for f in std::mem::take(&mut raw_input.dropped_files)
            .into_iter()
            .filter(|f| f.path().parent() != Some(Path::new(DROPS)))
        {
            wasm_bindgen_futures::spawn_local(async move {
                if let Ok(bytes) = f.bytes_async().await
                    && let Some(name) = f.path().file_name()
                {
                    let path = Path::new(DROPS).join(name);
                    fs::put(&path, bytes);
                    DROPPED.with_borrow_mut(|d| d.push(path));
                    repaint();
                }
            });
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, _: &mut eframe::Frame) {
        if !self.started {
            self.started = true;
            self.start();
        }
        self.app.ui(ui);
        self.after();
    }
}

pub fn start() {
    let open = Closure::<dyn Fn(JsValue)>::new(take_in);
    call("onOpen", &[open.into_js_value()]);
    wasm_bindgen_futures::spawn_local(async {
        let Some(document) = web_sys::window().and_then(|window| window.document()) else {
            call("failed", &["Suhina requires a browser document.".into()]);
            return;
        };
        let Some(canvas) = document
            .get_element_by_id("suhina_canvas")
            .and_then(|canvas| canvas.dyn_into::<web_sys::HtmlCanvasElement>().ok())
        else {
            call("failed", &["Suhina's canvas is missing.".into()]);
            return;
        };
        let started = eframe::WebRunner::new()
            .start(canvas, eframe::WebOptions::default(), Box::new(|cc| Ok(Box::new(Web::new(cc)))))
            .await;
        if let Some(loading) = document.get_element_by_id("suhina_loading") {
            match started {
                Ok(()) => {
                    loading.remove();
                    call("ready", &[]);
                }
                Err(error) => {
                    let message = format!("Suhina could not start: {error:?}");
                    loading.set_text_content(Some(&message));
                    call("failed", &[message.into()]);
                }
            }
        }
    });
}
