import XCTest
@testable import Topiary

/// Stands in for the server's card create: a repeated idempotency key returns the card that key already made, and
/// `dropNextReply` makes the next card but loses the reply, as a dropped connection would.
final class FakeCards: URLProtocol {
    static var keys: [String] = []
    static var made: [String: String] = [:]
    static var dropNextReply = false

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let input = (try? JSONSerialization.jsonObject(with: Self.body(of: request))) as? [String: Any] ?? [:]
        let key = input["idempotencyKey"] as? String ?? ""
        Self.keys.append(key)
        let existing = Self.made[key] != nil
        if !existing { Self.made[key] = "c\(Self.made.count + 1)" }
        if Self.dropNextReply {
            Self.dropNextReply = false
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        let json = """
        {"id":"\(Self.made[key]!)","title":"\(input["title"] as? String ?? "")","body":"","repo":"/r","status":"ready","priority":0,\
        "createdAt":"2025-01-01T00:00:00.000Z","updatedAt":"2025-01-01T00:00:00.000Z"}
        """
        let response = HTTPURLResponse(url: request.url!, statusCode: existing ? 200 : 201, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    /// URLSession hands a protocol the body as a stream, not `httpBody`.
    private static func body(of request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open(); defer { stream.close() }
        var data = Data(), buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable { let read = stream.read(&buffer, maxLength: buffer.count); if read <= 0 { break }; data.append(buffer, count: read) }
        return data
    }
}

final class CardDraftTests: XCTestCase {
    private func api() -> APIClient {
        FakeCards.keys = []; FakeCards.made = [:]; FakeCards.dropNextReply = false
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FakeCards.self]
        return APIClient(baseURL: URL(string: "http://topiary.test")!, configuration: config)
    }

    func testTryingAgainAfterALostReplyGetsTheCardTheFirstTryMade() async throws {
        let api = api(), draft = CardDraft()
        FakeCards.dropNextReply = true
        do {
            _ = try await draft.create(api, board: "b", title: "Renew the domain", body: "", triage: false)
            XCTFail("the reply was lost, so the first try fails")
        } catch {}
        let card = try await draft.create(api, board: "b", title: "Renew the domain", body: "", triage: false)
        XCTAssertEqual(card.id, "c1")
        XCTAssertEqual(FakeCards.made.count, 1, "one card, so one paid run at most")
        XCTAssertEqual(FakeCards.keys.count, 2)
        XCTAssertEqual(FakeCards.keys[0], FakeCards.keys[1], "the retry repeats the first try's key")
        XCTAssertTrue(FakeCards.keys[0].hasPrefix("ui:"))

        // After a confirmed card, the next create is a different card with its own key.
        let next = try await draft.create(api, board: "b", title: "Pay the invoice", body: "", triage: true)
        XCTAssertEqual(next.id, "c2")
        XCTAssertNotEqual(FakeCards.keys[2], FakeCards.keys[0])
    }
}
