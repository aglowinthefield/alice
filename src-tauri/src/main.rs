#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod server;

use server::Destination;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        RwLock,
    },
};
use tauri::{
    webview::{DownloadEvent, NewWindowFeatures, NewWindowResponse},
    Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
struct Connection {
    serial: tokio::sync::Mutex<()>,
    origin: RwLock<Option<url::Url>>,
}

fn remote_window(app: &tauri::AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("remote")
}

fn local_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "connection" {
        return Err("Only the local connection window can manage the server address.".into());
    }
    Ok(())
}

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|path| path.join("server-url"))
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn saved_server(window: WebviewWindow, app: tauri::AppHandle) -> Result<String, String> {
    local_only(&window)?;
    server::load(&settings_path(&app)?)
}

fn show_connection(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("connection") {
        if let Err(error) = window.show().and_then(|_| window.set_focus()) {
            eprintln!("Cannot show connection settings: {error}");
        }
    }
}

fn open_in_browser(app: &tauri::AppHandle, url: &url::Url) {
    if server::browser_url(url) {
        if let Err(error) = app.opener().open_url(url.as_str(), None::<&str>) {
            eprintln!("Cannot open link in the browser: {error}");
            show_connection(app);
        }
    }
}

#[tauri::command]
async fn connect(
    window: WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, Connection>,
    address: String,
    allow_http: bool,
) -> Result<(), String> {
    local_only(&window)?;
    let _connecting = state
        .serial
        .try_lock()
        .map_err(|_| "A connection is already in progress.".to_string())?;
    let url = server::probe_first(server::server_candidates(&address, allow_http)?).await?;
    server::save(&settings_path(&app)?, &url)?;
    open_remote(&app, &state, url)?;
    // The remote window is up, so the connection window has done its job.
    if let Err(error) = window.hide() {
        eprintln!("Cannot hide connection settings: {error}");
    }
    Ok(())
}

/// Points the remote window at `url`, creating and showing it.
fn open_remote(app: &tauri::AppHandle, state: &Connection, url: url::Url) -> Result<(), String> {
    let previous = state
        .origin
        .write()
        .map_err(|error| error.to_string())?
        .replace(url.clone());
    let url_for_drag = url.clone();
    let result = if let Some(remote) = remote_window(app) {
        remote
            .navigate(url)
            .map(|_| remote)
            .map_err(|error| error.to_string())
    } else {
        create_remote(app, url)
    };
    if let Err(error) = allow_window_controls(app, &url_for_drag) {
        eprintln!("Cannot enable the window controls: {error}");
    }
    let remote = match result {
        Ok(remote) => remote,
        Err(error) => {
            *state.origin.write().map_err(|error| error.to_string())? = previous;
            return Err(error);
        }
    };
    remote
        .show()
        .and_then(|_| remote.set_focus())
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// Opens the saved server on launch. Shows the connection window if there is none or it is unreachable.
async fn auto_connect(app: tauri::AppHandle) {
    let state = app.state::<Connection>();
    let _connecting = state.serial.lock().await;
    let attempt = async {
        let saved = server::load(&settings_path(&app)?)?;
        if saved.is_empty() {
            return Err(String::new());
        }
        let url = server::server_url(&saved, true)?;
        server::probe(&url).await?;
        open_remote(&app, &state, url)
    };
    if let Err(error) = attempt.await {
        if !error.is_empty() {
            eprintln!("Cannot reconnect to the saved server: {error}");
        }
        show_connection(&app);
    }
}

/// The hosted page paints the title bar, so it may drag the window and work its window controls.
/// The grant is scoped to the connected origin and added when the user connects.
fn allow_window_controls(app: &tauri::AppHandle, url: &url::Url) -> Result<(), String> {
    let origin = url.origin().ascii_serialization();
    let capability = tauri::ipc::CapabilityBuilder::new(format!("remote-window-{}", origin))
        .remote(format!("{origin}/*"))
        .window("remote")
        .permission("core:window:allow-start-dragging")
        .permission("core:window:allow-toggle-maximize")
        .permission("core:window:allow-is-maximized")
        .permission("core:window:allow-minimize")
        .permission("core:window:allow-close");
    app.add_capability(capability)
        .map_err(|error| error.to_string())
}

/// Where `target` goes, judged against the connected server. Server pages, popups and downloads stay in a webview,
/// which holds the server's sign-in cookie; the system browser has none and would get 401 from a server with
/// TOPIARY_TOKEN.
fn destination(app: &tauri::AppHandle, target: &url::Url) -> Destination {
    let connection = app.state::<Connection>();
    let origin = connection.origin.read();
    match origin {
        Ok(origin) => server::destination(origin.as_ref(), target),
        Err(_) => Destination::Browser,
    }
}

type ServerWindowBuilder<'a> = WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle>;

/// The navigation, popup and download rules of every window that shows the server, the main one and its popups alike.
fn guard_server_window<'a>(
    builder: ServerWindowBuilder<'a>,
    app: &tauri::AppHandle,
) -> ServerWindowBuilder<'a> {
    let navigation_app = app.clone();
    let popup_app = app.clone();
    let download_app = app.clone();
    builder
        .on_navigation(move |target| match destination(&navigation_app, target) {
            Destination::Webview => true,
            // The Settings > Server section links here: open the native connection window.
            Destination::Connection => {
                show_connection(&navigation_app);
                false
            }
            Destination::Browser => {
                open_in_browser(&navigation_app, target);
                false
            }
        })
        .on_new_window(
            move |target, features| match destination(&popup_app, &target) {
                // Open original on an attachment.
                Destination::Webview => match open_popup(&popup_app, target, features) {
                    Ok(window) => NewWindowResponse::Create { window },
                    Err(error) => {
                        eprintln!("Cannot open a Topiary popup: {error}");
                        NewWindowResponse::Deny
                    }
                },
                Destination::Connection => {
                    show_connection(&popup_app);
                    NewWindowResponse::Deny
                }
                Destination::Browser => {
                    open_in_browser(&popup_app, &target);
                    NewWindowResponse::Deny
                }
            },
        )
        .on_download(move |_, event| {
            if let DownloadEvent::Requested { url, .. } = event {
                // The webview saves a server file into Downloads under its suggested name, signed in.
                if destination(&download_app, &url) == Destination::Webview {
                    return true;
                }
                open_in_browser(&download_app, &url);
            }
            false
        })
}

/// A popup from a server window. `window_features` makes it a related webview (the opener's WebKitGTK context, WKWebView
/// configuration or WebView2 environment), so it shares the sign-in cookie; the guard gives it the same rules, which
/// the platform's default popup would not have.
fn open_popup(
    app: &tauri::AppHandle,
    url: url::Url,
    features: NewWindowFeatures,
) -> tauri::Result<WebviewWindow> {
    static POPUPS: AtomicUsize = AtomicUsize::new(0);
    let label = format!("popup-{}", POPUPS.fetch_add(1, Ordering::Relaxed));
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title("Topiary")
        .inner_size(960.0, 720.0)
        .window_features(features);
    guard_server_window(builder, app).build()
}

fn create_remote(app: &tauri::AppHandle, url: url::Url) -> Result<WebviewWindow, String> {
    let builder = WebviewWindowBuilder::new(app, "remote", WebviewUrl::External(url))
        .title("Topiary")
        // The page paints its own title bar on macOS and Windows; see docs/desktop.md.
        // WebView2 runs this before <html> exists, so on Windows it waits for the element.
        .initialization_script(format!(
            "(() => {{ const mark = () => {{ document.documentElement.dataset.desktop = '{}'; }}; if (document.documentElement) mark(); else new MutationObserver((_, observer) => {{ if (document.documentElement) {{ observer.disconnect(); mark(); }} }}).observe(document, {{ childList: true }}); }})();",
            if cfg!(target_os = "macos") {
                "macos"
            } else if cfg!(windows) {
                "windows"
            } else {
                "other"
            }
        ));
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    // Windows gets no native frame: the page draws the strip and the minimise, maximise and close buttons.
    #[cfg(windows)]
    let builder = builder.decorations(false);
    let remote = guard_server_window(builder, app)
        // Keep HTML5 card dragging and file drops available in WebView2.
        .disable_drag_drop_handler()
        // GTK download handlers belong to their WebContext, not their window.
        // Keep one remote window and isolate its context from the launcher.
        .data_directory(
            app.path()
                .app_data_dir()
                .map_err(|error| error.to_string())?
                .join("remote"),
        )
        .inner_size(1280.0, 860.0)
        .min_inner_size(720.0, 480.0)
        .build()
        .map_err(|error| format!("Cannot open the Topiary window: {error}"))?;
    let close_app = app.clone();
    remote.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            // Closing the main window quits on Windows, as Windows apps do.
            if cfg!(windows) {
                close_app.exit(0);
                return;
            }
            api.prevent_close();
            if let Some(window) = remote_window(&close_app) {
                if let Err(error) = window.hide() {
                    eprintln!("Cannot hide Topiary: {error}");
                }
            }
            show_connection(&close_app);
        }
    });
    Ok(remote)
}

/// Cmd-, opens the hosted Settings page. Without a connected server there is nothing to open,
/// so it falls back to the connection window.
#[cfg(not(windows))]
fn open_settings(app: &tauri::AppHandle) {
    let Some(remote) = remote_window(app) else {
        show_connection(app);
        return;
    };
    let script = "if (!location.pathname.startsWith('/settings')) { history.pushState(null, '', '/settings/general'); dispatchEvent(new PopStateEvent('popstate')); }";
    if remote.eval(script).is_err() {
        show_connection(app);
        return;
    }
    if let Err(error) = remote.show().and_then(|_| remote.set_focus()) {
        eprintln!("Cannot show Topiary: {error}");
    }
}

#[cfg(not(windows))]
fn install_menu(app: &mut tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, Some("CmdOrCtrl+,"))?;
    let connection_item = MenuItem::with_id(
        app,
        "connection",
        "Connect to another server…",
        true,
        None::<&str>,
    )?;
    let reload = MenuItem::with_id(app, "reload", "Reload Topiary", true, Some("CmdOrCtrl+R"))?;
    let browser = MenuItem::with_id(
        app,
        "browser",
        "Open Topiary in browser",
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = PredefinedMenuItem::quit(app, None)?;
    let mut topiary_items: Vec<&dyn tauri::menu::IsMenuItem<_>> =
        vec![&settings, &connection_item, &reload, &browser, &separator];
    // A custom menu replaces the default one, so restore macOS's Cmd+H items.
    #[cfg(target_os = "macos")]
    let (hide, hide_others, show_all, hide_separator) = (
        PredefinedMenuItem::hide(app, None)?,
        PredefinedMenuItem::hide_others(app, None)?,
        PredefinedMenuItem::show_all(app, None)?,
        PredefinedMenuItem::separator(app)?,
    );
    #[cfg(target_os = "macos")]
    topiary_items.extend([
        &hide as &dyn tauri::menu::IsMenuItem<_>,
        &hide_others,
        &show_all,
        &hide_separator,
    ]);
    topiary_items.push(&quit);
    let topiary = Submenu::with_items(app, "Topiary", true, &topiary_items)?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    app.set_menu(Menu::with_items(app, &[&topiary, &edit, &window])?)?;
    app.on_menu_event(|app, event| match event.id().as_ref() {
        "connection" => show_connection(app),
        "settings" => open_settings(app),
        "reload" => {
            if let Some(window) = remote_window(app) {
                if let Err(error) = window.reload() {
                    eprintln!("Cannot reload Topiary: {error}");
                    show_connection(app);
                }
            }
        }
        "browser" => {
            if let Some(window) = remote_window(app) {
                if let Ok(url) = window.url() {
                    open_in_browser(app, &url);
                }
            }
        }
        _ => {}
    });
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(Connection::default())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![saved_server, connect])
        .setup(|app| {
            let dev_page = cfg!(debug_assertions)
                .then(|| app.config().build.dev_url.clone())
                .flatten();
            let connection =
                WebviewWindowBuilder::new(app, "connection", WebviewUrl::App("index.html".into()))
                    .title("Connect to Topiary")
                    // Shown only when there is no saved server or it cannot be reached.
                    .visible(false)
                    .inner_size(620.0, 620.0)
                    .min_inner_size(420.0, 560.0)
                    // The privileged window must never become a remote browser.
                    .on_navigation(move |url| {
                        server::connection_page(url)
                            || server::dev_connection_page(dev_page.as_ref(), url)
                    })
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .build()?;
            tauri::async_runtime::spawn(auto_connect(app.handle().clone()));
            let handle = app.handle().clone();
            connection.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if remote_window(&handle)
                        .and_then(|window| window.is_visible().ok())
                        .unwrap_or(false)
                    {
                        api.prevent_close();
                        if let Some(window) = handle.get_webview_window("connection") {
                            if let Err(error) = window.hide() {
                                eprintln!("Cannot hide connection settings: {error}");
                            }
                        }
                    } else {
                        handle.exit(0);
                    }
                }
            });
            // Windows has no menu bar: the page draws the title bar, WebView2 reloads on Ctrl+R and the page opens Settings on Ctrl+,.
            #[cfg(not(windows))]
            install_menu(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Topiary desktop failed to start");
}
