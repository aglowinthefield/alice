use std::{io::Write, path::Path, time::Duration};
use url::Url;

pub fn server_url(value: &str, allow_http: bool) -> Result<Url, String> {
    let url = Url::parse(value.trim()).map_err(|_| {
        "Enter a full server address, such as https://topiary.example.ts.net.".to_string()
    })?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Use an HTTP or HTTPS server address.".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Do not include credentials in the server address.".into());
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err("Enter only the server origin, without a path, query, or fragment.".into());
    }
    if url.host_str() == Some("tauri.localhost") {
        return Err("This hostname is reserved for the desktop connection screen.".into());
    }
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() == "http" && !loopback && !allow_http {
        return Err("Use HTTPS, or explicitly allow HTTP on a trusted private network.".into());
    }
    Ok(url)
}

/// Addresses typed without a scheme try HTTPS and, where HTTP is allowed, HTTP, in that order of preference.
/// Without a port they use Topiary's default, 4317.
pub fn server_candidates(value: &str, allow_http: bool) -> Result<Vec<Url>, String> {
    let value = value.trim();
    if value.is_empty() {
        return Err("Enter your server address, such as topiary.example.ts.net.".into());
    }
    if value.contains("://") {
        return Ok(vec![server_url(value, allow_http)?]);
    }
    // A non-special scheme keeps the port exactly as typed, so ":443" is not mistaken for no port.
    let typed_port = Url::parse(&format!("topiary://{value}"))
        .ok()
        .and_then(|url| url.port());
    let mut candidates = Vec::new();
    for scheme in ["https", "http"] {
        let mut url = match server_url(&format!("{scheme}://{value}"), allow_http) {
            Ok(url) => url,
            Err(error) if scheme == "https" => return Err(error),
            Err(_) => continue,
        };
        if typed_port.is_none() {
            url.set_port(Some(4317))
                .map_err(|_| "Enter a valid server address.".to_string())?;
        }
        candidates.push(url);
    }
    Ok(candidates)
}

pub fn same_origin(server: &Url, target: &Url) -> bool {
    matches!(target.scheme(), "http" | "https") && target.origin() == server.origin()
}

/// Where a page, popup or download from a window showing the server goes.
#[derive(Debug, PartialEq)]
pub enum Destination {
    /// The server's own: stays in its webview, which holds the sign-in cookie.
    Webview,
    /// The Settings > Server link: the native connection window.
    Connection,
    /// Anything else, or anything while no server is connected: the system browser.
    Browser,
}

/// Every window that shows the server, popups included, decides with this, so a popup follows the main window's rules.
pub fn destination(server: Option<&Url>, target: &Url) -> Destination {
    match server {
        Some(origin) if same_origin(origin, target) && target.path() == "/__desktop/connection" => {
            Destination::Connection
        }
        Some(origin) if same_origin(origin, target) => Destination::Webview,
        _ => Destination::Browser,
    }
}

pub fn connection_page(url: &Url) -> bool {
    matches!(
        url.as_str(),
        "tauri://localhost"
            | "tauri://localhost/"
            | "tauri://localhost/index.html"
            | "http://tauri.localhost/"
            | "http://tauri.localhost/index.html"
            | "https://tauri.localhost/"
            | "https://tauri.localhost/index.html"
    )
}

/// `tauri dev` serves the bundled page from a local dev server instead of the app protocol.
pub fn dev_connection_page(dev_url: Option<&Url>, url: &Url) -> bool {
    dev_url.is_some_and(|dev| {
        url.origin() == dev.origin()
            && matches!(url.path(), "/" | "/index.html")
            && url.query().is_none()
            && url.fragment().is_none()
    })
}

pub fn browser_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
}

pub fn load(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(value) => server_url(&value, true).map(|url| url.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("Cannot read the saved server address: {error}")),
    }
}

pub fn save(path: &Path, url: &Url) -> Result<(), String> {
    let parent = path.parent().ok_or("No settings directory is available.")?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("Cannot create the settings directory: {error}"))?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    file.write_all(url.as_str().as_bytes())
        .map_err(|error| error.to_string())?;
    file.as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    file.persist(path)
        .map_err(|error| format!("Cannot save the server address: {error}"))?;
    Ok(())
}

#[derive(serde::Deserialize)]
struct Status {
    #[serde(rename = "draining")]
    _draining: bool,
    #[serde(rename = "activeRuns")]
    _active_runs: u64,
}

#[derive(serde::Deserialize)]
struct Refusal {
    code: String,
}

/// Probes every candidate at once and returns the first one, in order, that answers.
/// When none do, the error from a server that answered beats a connection failure.
pub async fn probe_first(candidates: Vec<Url>) -> Result<Url, String> {
    let tasks: Vec<_> = candidates
        .iter()
        .cloned()
        .map(|url| tauri::async_runtime::spawn(async move { probe(&url).await }))
        .collect();
    let mut errors = Vec::new();
    let mut winner = None;
    for (url, task) in candidates.into_iter().zip(tasks) {
        match task
            .await
            .map_err(|error| error.to_string())
            .and_then(|result| result)
        {
            Ok(()) if winner.is_none() => winner = Some(url),
            Ok(()) => {}
            Err(error) => errors.push(error),
        }
    }
    if let Some(url) = winner {
        return Ok(url);
    }
    let answered = errors
        .iter()
        .position(|error| !error.starts_with("Cannot reach Topiary"));
    Err(errors.swap_remove(answered.unwrap_or(errors.len() - 1)))
}

pub async fn probe(url: &Url) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?;
    let status = client.get(url.join("api/status").map_err(|error| error.to_string())?)
        .send().await.map_err(|error| format!("Cannot reach Topiary. Check the address, TLS certificate, and Tailnet connection. {error}"))?;
    // A server with TOPIARY_TOKEN refuses the status API with its token_required code. Its hosted UI asks for the
    // token, and the webview keeps the cookie.
    let protected = status.status() == reqwest::StatusCode::UNAUTHORIZED;
    if protected {
        let refusal = status.json::<Refusal>().await;
        if !refusal.is_ok_and(|refusal| refusal.code == "token_required") {
            return Err("Topiary returned HTTP 401. Use a direct private server address; login redirects are not supported.".into());
        }
    } else if status.status() == reqwest::StatusCode::FORBIDDEN {
        return Err(
            "Topiary rejected this hostname. Add it to TOPIARY_ALLOWED_HOSTS on the server.".into(),
        );
    } else if !status.status().is_success() {
        return Err(format!("Topiary returned HTTP {}. Use a direct private server address; login redirects are not supported.", status.status()));
    } else {
        status
            .json::<Status>()
            .await
            .map_err(|_| "This address did not return Topiary's status API.".to_string())?;
    }
    let page = client
        .get(url.clone())
        .send()
        .await
        .map_err(|error| format!("Cannot load the Topiary UI: {error}"))?;
    let html = page
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/html"))
        });
    // Signed out, a protected server answers its page with the sign-in form, 401 and HTML, only when it hosts the UI.
    let shown = page.status().is_success()
        || (protected && page.status() == reqwest::StatusCode::UNAUTHORIZED);
    if !shown || !html {
        return Err("The server is reachable but is not serving the Topiary UI. Build it and set TOPIARY_SERVE_UI=1 on the server.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Read, net::TcpListener, thread};

    #[test]
    fn validates_and_normalizes_server_origins() {
        assert_eq!(
            server_url(" https://TOPIARY.example:443 ", false)
                .unwrap()
                .as_str(),
            "https://topiary.example/"
        );
        assert!(server_url("http://127.0.0.1:4317", false).is_ok());
        assert!(server_url("http://topiary.example:4317", true).is_ok());
        for value in [
            "http://topiary.example",
            "file:///tmp/a",
            "javascript:alert(1)",
            "https://user:secret@topiary.example",
            "https://topiary.example/board/1",
            "https://topiary.example/?key=secret",
            "https://topiary.example/#board",
            "https://tauri.localhost",
            "topiary.example",
        ] {
            assert!(server_url(value, false).is_err(), "accepted {value}");
        }
    }

    #[test]
    fn addresses_without_a_scheme_try_https_then_http_on_port_4317() {
        let urls = |value, allow_http| -> Vec<String> {
            server_candidates(value, allow_http)
                .unwrap()
                .iter()
                .map(|url| url.to_string())
                .collect()
        };
        assert_eq!(
            urls(" mochi.example.ts.net ", true),
            [
                "https://mochi.example.ts.net:4317/",
                "http://mochi.example.ts.net:4317/"
            ]
        );
        assert_eq!(
            urls("mochi.example.ts.net:4318", false),
            ["https://mochi.example.ts.net:4318/"]
        );
        assert_eq!(
            urls("topiary.example:443", false),
            ["https://topiary.example/"]
        );
        assert_eq!(
            urls("127.0.0.1", false),
            ["https://127.0.0.1:4317/", "http://127.0.0.1:4317/"]
        );
        assert_eq!(
            urls("https://topiary.example", false),
            ["https://topiary.example/"]
        );
        for value in ["", "topiary.example/board/1", "user:secret@topiary.example"] {
            assert!(server_candidates(value, true).is_err(), "accepted {value}");
        }
    }

    #[test]
    fn remote_navigation_stays_on_the_exact_origin() {
        let origin = server_url("https://topiary.example:8443", false).unwrap();
        assert!(same_origin(
            &origin,
            &Url::parse("https://topiary.example:8443/board/1").unwrap()
        ));
        // Attachment downloads and Open original stay in the signed-in webview.
        assert!(same_origin(
            &origin,
            &Url::parse("https://topiary.example:8443/api/boards/b/cards/c/attachments/a").unwrap()
        ));
        for target in [
            "http://topiary.example:8443/",
            "https://topiary.example/",
            "https://topiary.example.evil:8443/",
            "https://other.example:8443/",
            "file:///tmp/a",
            "tauri://localhost/",
        ] {
            assert!(
                !same_origin(&origin, &Url::parse(target).unwrap()),
                "allowed {target}"
            );
        }
        for target in [
            "file:///tmp/a",
            "javascript:alert(1)",
            "data:text/html,hello",
            "mailto:a@example.org",
            "https://user:secret@example.org/",
        ] {
            assert!(
                !browser_url(&Url::parse(target).unwrap()),
                "opened {target}"
            );
        }
        assert!(browser_url(
            &Url::parse("https://github.com/example/repo").unwrap()
        ));
    }

    #[test]
    fn server_windows_and_their_popups_keep_server_pages_and_send_the_rest_to_the_browser() {
        let server = server_url("https://topiary.example:8443", false).unwrap();
        let at = |target: &str| destination(Some(&server), &Url::parse(target).unwrap());
        // Open original and attachment downloads stay signed in.
        assert_eq!(
            at("https://topiary.example:8443/api/boards/b/cards/c/attachments/a"),
            Destination::Webview
        );
        assert_eq!(
            at("https://topiary.example:8443/__desktop/connection"),
            Destination::Connection
        );
        // A popup opened on the server that then follows a link off it hands that page to the browser.
        for target in [
            "https://github.com/example/repo/pull/1",
            "http://topiary.example:8443/",
            "https://topiary.example/",
        ] {
            assert_eq!(at(target), Destination::Browser, "{target}");
        }
        assert_eq!(
            destination(None, &Url::parse("https://topiary.example:8443/").unwrap()),
            Destination::Browser
        );
    }

    #[test]
    fn connection_window_loads_bundled_pages_but_cannot_leave_them() {
        for address in [
            "tauri://localhost",
            "tauri://localhost/",
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
        ] {
            assert!(
                connection_page(&Url::parse(address).unwrap()),
                "blocked {address}"
            );
        }
        for address in [
            "https://example.org/",
            "https://tauri.localhost.evil/",
            "http://tauri.localhost:4317/",
            "tauri://localhost/remote.html",
            "file:///tmp/a",
        ] {
            assert!(
                !connection_page(&Url::parse(address).unwrap()),
                "allowed {address}"
            );
        }
    }

    #[test]
    fn dev_connection_page_only_allows_the_dev_server_page() {
        let dev = Url::parse("http://127.0.0.1:1430").unwrap();
        for address in ["http://127.0.0.1:1430/", "http://127.0.0.1:1430/index.html"] {
            assert!(
                dev_connection_page(Some(&dev), &Url::parse(address).unwrap()),
                "blocked {address}"
            );
        }
        for address in [
            "http://127.0.0.1:1431/",
            "http://localhost:1430/",
            "http://127.0.0.1:1430/remote.html",
            "http://127.0.0.1:1430/?next=x",
        ] {
            assert!(
                !dev_connection_page(Some(&dev), &Url::parse(address).unwrap()),
                "allowed {address}"
            );
        }
        assert!(!dev_connection_page(
            None,
            &Url::parse("http://127.0.0.1:1430/").unwrap()
        ));
    }

    #[test]
    fn settings_survive_restart_and_replacement_and_reject_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/server-url");
        assert_eq!(load(&path).unwrap(), "");
        save(&path, &server_url("https://first.example", false).unwrap()).unwrap();
        assert_eq!(load(&path).unwrap(), "https://first.example/");
        save(&path, &server_url("https://second.example", false).unwrap()).unwrap();
        assert_eq!(load(&path).unwrap(), "https://second.example/");
        std::fs::write(path, "file:///etc/passwd").unwrap();
        assert!(load(&dir.path().join("nested/server-url")).is_err());
    }

    // Exercise the real HTTP boundary; no request client or response parser is mocked.
    async fn check(
        responses: Vec<(&'static str, &'static str, &'static str)>,
    ) -> Result<(), String> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let handle = thread::spawn(move || {
            for (index, (status, content_type, body)) in responses.into_iter().enumerate() {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = [0; 4096];
                let length = stream.read(&mut request).unwrap();
                let request = std::str::from_utf8(&request[..length]).unwrap();
                assert!(request.starts_with(if index == 0 {
                    "GET /api/status "
                } else {
                    "GET / "
                }));
                write!(stream, "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let result = probe(&url).await;
        handle.join().unwrap();
        result
    }

    #[tokio::test]
    async fn probes_both_the_topiary_api_and_hosted_ui() {
        assert!(check(vec![
            (
                "200 OK",
                "application/json",
                r#"{"draining":false,"activeRuns":2}"#
            ),
            ("200 OK", "text/html; charset=utf-8", "<!doctype html>")
        ])
        .await
        .is_ok());
        // A token-protected server that hosts the UI: the page is its sign-in form.
        assert!(check(vec![
            (
                "401 Unauthorized",
                "application/json",
                r#"{"code":"token_required","error":"needs its token"}"#
            ),
            (
                "401 Unauthorized",
                "text/html; charset=utf-8",
                "<!doctype html>"
            )
        ])
        .await
        .is_ok());
        // A token-protected server without the UI answers its page with JSON, so it is no desktop destination.
        assert!(check(vec![
            (
                "401 Unauthorized",
                "application/json",
                r#"{"code":"token_required","error":"needs its token"}"#
            ),
            (
                "401 Unauthorized",
                "application/json",
                r#"{"code":"token_required"}"#
            )
        ])
        .await
        .unwrap_err()
        .contains("TOPIARY_SERVE_UI"));
        assert!(check(vec![("401 Unauthorized", "text/html", "login")])
            .await
            .unwrap_err()
            .contains("401"));
        assert!(check(vec![("403 Forbidden", "application/json", "{}")])
            .await
            .unwrap_err()
            .contains("TOPIARY_ALLOWED_HOSTS"));
        assert!(check(vec![("302 Found", "text/html", "login")])
            .await
            .unwrap_err()
            .contains("login redirects"));
        assert!(check(vec![("200 OK", "application/json", "{}")])
            .await
            .unwrap_err()
            .contains("status API"));
        assert!(check(vec![
            (
                "200 OK",
                "application/json",
                r#"{"draining":false,"activeRuns":0}"#
            ),
            ("404 Not Found", "application/json", "{}")
        ])
        .await
        .unwrap_err()
        .contains("TOPIARY_SERVE_UI"));
    }
}
