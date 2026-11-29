import XCTest
@testable import Topiary

/// Stands in for a Topiary server started with TOPIARY_TOKEN that answers only over plain HTTP, on any port, and records
/// the URL and Authorization header of every request it gets, HTTPS attempts included.
final class FakeProtectedServer: URLProtocol {
    static let token = "right-token-0123456789"
    /// The HTTPS and HTTP probes run at once, on two sessions, so the log is locked.
    private static let lock = NSLock()
    private static var log: [(url: URL, authorization: String?)] = []
    static var seen: [(url: URL, authorization: String?)] {
        get { lock.lock(); defer { lock.unlock() }; return log }
        set { lock.lock(); defer { lock.unlock() }; log = newValue }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!, authorization = request.value(forHTTPHeaderField: "Authorization")
        Self.lock.lock(); Self.log.append((url, authorization)); Self.lock.unlock()
        guard url.scheme == "http" else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        let accepted = authorization == "Bearer \(Self.token)"
        let body = accepted ? #"{"hostname":"mochi","draining":false,"activeRuns":0}"# : #"{"code":"token_required","error":"This Topiary server needs its token."}"#
        let response = HTTPURLResponse(url: url, statusCode: accepted ? 200 : 401, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

final class ServerLoginTests: XCTestCase {
    private let server = URL(string: "http://topiary.test:4317")!
    private let tokens = TokenStore(service: "dev.topiary.ios.tests.server-token")
    private var authorizations: [String?] { FakeProtectedServer.seen.map { $0.authorization } }

    private static func configuration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FakeProtectedServer.self]
        return config
    }

    private func connect(_ address: String, token: String = "") async throws -> URL {
        try await ServerLogin.connect(address, token: token, configuration: Self.configuration, tokens: tokens)
    }

    private func refused(_ address: String, token: String = "", _ message: String, file: StaticString = #filePath, line: UInt = #line) async {
        do {
            _ = try await connect(address, token: token)
            XCTFail("connected to \(address)", file: file, line: line)
        } catch {
            XCTAssertTrue(error.localizedDescription.contains(message), error.localizedDescription, file: file, line: line)
        }
    }

    override func setUp() { FakeProtectedServer.seen = []; tokens.removeAll() }
    override func tearDown() { tokens.removeAll() }

    func testCandidatesAreProbedWithoutATokenAndHTTPMustBeTypedBeforeOneIsSent() async throws {
        await refused("topiary.test", token: FakeProtectedServer.token, "type http://")
        XCTAssertEqual(Set(FakeProtectedServer.seen.map { $0.url.scheme! }), ["https", "http"])
        XCTAssertEqual(authorizations, [nil, nil], "no candidate got the token")
        XCTAssertNil(tokens.token(for: server))

        FakeProtectedServer.seen = []
        let typed = try await connect("http://topiary.test", token: FakeProtectedServer.token)
        XCTAssertEqual(typed, server)
        XCTAssertEqual(authorizations, [nil, "Bearer \(FakeProtectedServer.token)"], "one anonymous probe, then the token to the chosen origin")
        XCTAssertEqual(tokens.token(for: server), FakeProtectedServer.token)
    }

    func testAWrongReplacementTokenLeavesTheSavedOneInPlace() async {
        tokens.save(FakeProtectedServer.token, for: server)
        await refused("http://topiary.test", token: "wrong-token-0123456789", "That is not this server's TOPIARY_TOKEN.")
        XCTAssertEqual(tokens.token(for: server), FakeProtectedServer.token)
    }

    func testReconnectingWithoutASchemeDoesNotSendTheSavedTokenOverHTTP() async throws {
        tokens.save(FakeProtectedServer.token, for: server)
        await refused("topiary.test", "type http://")
        XCTAssertEqual(authorizations, [nil, nil])
        XCTAssertNil(ServerLogin.savedToken(for: server, address: "topiary.test", tokens: tokens))

        FakeProtectedServer.seen = []
        let saved = try await connect("http://topiary.test")
        XCTAssertEqual(saved, server)
        XCTAssertEqual(authorizations, [nil, "Bearer \(FakeProtectedServer.token)"])
        XCTAssertEqual(ServerLogin.savedToken(for: server, address: "http://topiary.test", tokens: tokens), FakeProtectedServer.token)
    }

    func testAnotherPortOnTheSameHostDoesNotGetTheSavedToken() async {
        tokens.save(FakeProtectedServer.token, for: server)
        await refused("http://topiary.test:4318", "needs its token")
        XCTAssertEqual(FakeProtectedServer.seen.map { $0.url.port }, [4318])
        XCTAssertEqual(authorizations, [nil])
        XCTAssertNil(tokens.token(for: URL(string: "http://topiary.test:4318")!))
        XCTAssertNil(tokens.token(for: URL(string: "https://topiary.test:4317")!), "HTTPS on the same port is another origin")
    }

    func testTheClientSendsItsTokenToItsOwnOriginOnly() async {
        let api = APIClient(baseURL: server, configuration: Self.configuration(), token: FakeProtectedServer.token)
        _ = try? await api.data("/boards/b/cards/c/attachments/a")
        _ = try? await api.data(from: URL(string: "http://topiary.test:4318/api/boards")!)
        _ = try? await api.data(from: URL(string: "http://elsewhere.test/picture.png")!)
        XCTAssertEqual(authorizations, ["Bearer \(FakeProtectedServer.token)", nil, nil])
    }
}
