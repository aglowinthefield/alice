import Foundation
import Security

/// Server tokens in the Keychain, one per origin: scheme, host and port. A token saved for http://mochi:4317 is never
/// sent to https://mochi:4317 or to http://mochi:4318. Tests use a `service` of their own.
struct TokenStore {
    var service = "dev.topiary.ios.server-token"

    func token(for url: URL) -> String? {
        guard let account = APIClient.origin(url) else { return nil }
        var query = base(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    func save(_ token: String, for url: URL) {
        guard let account = APIClient.origin(url) else { return }
        remove(account)
        var item = base(account)
        item[kSecValueData as String] = Data(token.utf8)
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(item as CFDictionary, nil)
    }

    /// Removes every token this store holds; tests start from none.
    func removeAll() {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service] as CFDictionary)
    }

    private func remove(_ account: String) { SecItemDelete(base(account) as CFDictionary) }

    private func base(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }
}

/// Picks the address a server answers on and checks its token before anything is saved.
///
/// Candidates are probed without a token. A token, typed or saved, goes only to the chosen origin, and over plain HTTP
/// only when the address itself starts with http://. A typed token replaces the saved one only after the server accepts
/// it, so a wrong one leaves the current connection working.
enum ServerLogin {
    /// Builds the base URL. An address without a scheme gets `scheme`; one without a port gets 4317.
    static func normalizedURL(_ raw: String, scheme: String = "http") -> URL? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") { text = scheme + "://" + text }
        guard var parts = URLComponents(string: text), parts.host != nil else { return nil }
        if parts.port == nil { parts.port = 4317 }
        return parts.url
    }

    /// The token to send to `url`, reached by typing `address`: the one saved for that origin, and over plain HTTP only
    /// when the address says http:// itself.
    static func savedToken(for url: URL, address: String, tokens: TokenStore = TokenStore()) -> String? {
        guard url.scheme == "https" || explicitHTTP(address) else { return nil }
        return tokens.token(for: url)
    }

    private static func explicitHTTP(_ address: String) -> Bool {
        address.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("http://")
    }

    /// Returns the base URL to save, or throws an error whose message says what to fix.
    /// Without a scheme it tries HTTPS (Tailscale Serve, a reverse proxy) and HTTP together and prefers HTTPS.
    /// An empty `token` uses the one saved for the chosen origin. Tests pass a `configuration` and `tokens` of their own.
    static func connect(_ address: String, token: String, configuration: @escaping () -> URLSessionConfiguration = { .default },
                        tokens: TokenStore = TokenStore()) async throws -> URL {
        let text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let schemes = text.contains("://") ? ["http"] : ["https", "http"]
        let urls = schemes.compactMap { normalizedURL(text, scheme: $0) }
        guard urls.count == schemes.count else { throw APIError(status: 0, message: "That doesn't look like an address. Try host:4317.") }
        let session = { () -> URLSessionConfiguration in
            let config = configuration()
            config.httpCookieStorage = nil
            config.httpShouldSetCookies = false
            return config
        }
        let probes = urls.map { APIClient(baseURL: $0, configuration: session()) }
        let results = await withTaskGroup(of: (Int, Error?).self) { group in
            for (i, probe) in probes.enumerated() {
                group.addTask {
                    do { let _: ServerStatus = try await probe.get("/status"); return (i, nil) } catch { return (i, error) }
                }
            }
            var out = [Error?](repeating: nil, count: urls.count)
            for await (i, error) in group { out[i] = error }
            return out
        }
        // A server with TOPIARY_TOKEN refuses the probe with token_required, which still shows it is Topiary.
        let protected = { (error: Error?) in (error as? APIError)?.code == "token_required" }
        guard let winner = results.firstIndex(where: { $0 == nil || protected($0) }) else {
            // Report the attempt that got furthest: a server's own refusal beats a failed handshake or connection.
            let errors = results.compactMap { $0 }
            throw errors.first { $0 is APIError } ?? errors.last!
        }
        let url = urls[winner]
        let typed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let insecure = APIError(status: 0, message: "This server answered only over HTTP. To send its token unencrypted, type http:// before the address.")
        if !typed.isEmpty {
            guard url.scheme == "https" || explicitHTTP(text) else { throw insecure }
            do { let _: ServerStatus = try await APIClient(baseURL: url, configuration: session(), token: typed).get("/status") }
            catch let error as APIError where error.status == 401 { throw APIError(status: 0, message: "That is not this server's TOPIARY_TOKEN.") }
            tokens.save(typed, for: url)
        } else if protected(results[winner]) {
            guard let saved = savedToken(for: url, address: text, tokens: tokens) else {
                if tokens.token(for: url) != nil { throw insecure }
                throw APIError(status: 0, message: "This server needs its token. Enter the TOPIARY_TOKEN value from the server's settings.")
            }
            do { let _: ServerStatus = try await APIClient(baseURL: url, configuration: session(), token: saved).get("/status") }
            catch let error as APIError where error.status == 401 { throw APIError(status: 0, message: "The token saved for this server no longer works. Enter its TOPIARY_TOKEN.") }
        }
        return url
    }
}
