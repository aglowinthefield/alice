import XCTest
@testable import Topiary

/// Stands in for the server's card create: a repeated idempotency key returns the card that key already made, and
/// `dropNextReply` makes the next card but loses the reply, as a dropped connection would. `resolve-create` answers the
/// card a key made or closes the key, so a later create under it is refused; each key it settles is in `settled`.
/// `failNextCreate` refuses the next create before it makes a card, and `dropNextSettleReply` closes the key but loses
/// the settlement's reply.
final class FakeCards: URLProtocol {
    static var keys: [String] = []
    static var settled: [String] = []
    static var closed: Set<String> = []
    static var made: [String: (id: String, title: String)] = [:]
    static var dropNextReply = false
    static var failNextCreate = false
    static var dropNextSettleReply = false

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let input = (try? JSONSerialization.jsonObject(with: Self.body(of: request))) as? [String: Any] ?? [:]
        let key = input["idempotencyKey"] as? String ?? ""
        if request.url!.path.hasSuffix("/resolve-create") {
            Self.settled.append(key)
            if Self.made[key] == nil { Self.closed.insert(key) }
            if Self.dropNextSettleReply { Self.dropNextSettleReply = false; return fail() }
            return reply(200, "{\"card\":\(Self.made[key].map(Self.card) ?? "null")}")
        }
        Self.keys.append(key)
        if Self.closed.contains(key) { return reply(409, "{\"code\":\"card_changed\",\"error\":\"Replaced by an edited draft\"}") }
        if Self.failNextCreate { Self.failNextCreate = false; return reply(500, "{\"error\":\"Database is locked\"}") }
        let existing = Self.made[key] != nil
        if !existing { Self.made[key] = (id: "c\(Self.made.count + 1)", title: input["title"] as? String ?? "") }
        if Self.dropNextReply { Self.dropNextReply = false; return fail() }
        reply(existing ? 200 : 201, Self.card(Self.made[key]!))
    }

    private static func card(_ made: (id: String, title: String)) -> String {
        """
        {"id":"\(made.id)","title":"\(made.title)","body":"","repo":"/r","status":"ready","priority":0,\
        "createdAt":"2025-01-01T00:00:00.000Z","updatedAt":"2025-01-01T00:00:00.000Z"}
        """
    }

    private func fail() { client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)) }

    private func reply(_ status: Int, _ json: String) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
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
        FakeCards.keys = []; FakeCards.settled = []; FakeCards.closed = []; FakeCards.made = [:]; FakeCards.dropNextReply = false
        FakeCards.failNextCreate = false; FakeCards.dropNextSettleReply = false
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
        XCTAssertEqual(FakeCards.settled, [], "an unchanged retry settles nothing")
    }

    func testAnEditedDraftAfterALostReplyNamesTheCardTheFirstTryMadeAndKeepsTheEdits() async throws {
        let api = api(), draft = CardDraft()
        FakeCards.dropNextReply = true
        do {
            _ = try await draft.create(api, board: "b", title: "Renew the domain", body: "", triage: false)
            XCTFail("the reply was lost, so the first try fails")
        } catch {}
        // The title changes and Triage is picked before trying again.
        do {
            _ = try await draft.create(api, board: "b", title: "Renew both domains", body: "", triage: true)
            XCTFail("the first try made a card, so the edited draft is not sent under its key")
        } catch let error as CardDraft.MadeEarlier {
            XCTAssertEqual(error.card.id, "c1")
            XCTAssertEqual(error.localizedDescription, "“Renew the domain” was created before your edits and is in Ready now. Try again to add this draft as another card.")
        }
        XCTAssertEqual(FakeCards.settled, [FakeCards.keys[0]], "the edited draft settled the first try")
        XCTAssertEqual(FakeCards.keys.count, 1, "and sent nothing")

        // Trying again makes the edited draft its own card under a new key.
        let edited = try await draft.create(api, board: "b", title: "Renew both domains", body: "", triage: true)
        XCTAssertEqual(edited.id, "c2")
        XCTAssertEqual(edited.title, "Renew both domains")
        XCTAssertNotEqual(FakeCards.keys[1], FakeCards.keys[0])
    }

    func testALostSettlementReplyIsSettledAgainEvenWhenTheDraftGoesBackToItsFirstFields() async throws {
        let api = api(), draft = CardDraft()
        FakeCards.failNextCreate = true
        do {
            _ = try await draft.create(api, board: "b", title: "Renew the domain", body: "", triage: false)
            XCTFail("the first create is refused")
        } catch {}
        FakeCards.dropNextSettleReply = true
        do {
            _ = try await draft.create(api, board: "b", title: "Renew both domains", body: "", triage: false)
            XCTFail("the settlement's reply was lost")
        } catch {}
        // Back to the first fields, whose key the server has closed.
        let card = try await draft.create(api, board: "b", title: "Renew the domain", body: "", triage: false)
        XCTAssertEqual(card.title, "Renew the domain")
        XCTAssertEqual(FakeCards.settled, [FakeCards.keys[0], FakeCards.keys[0]], "settled again before sending")
        XCTAssertEqual(FakeCards.keys.count, 2)
        XCTAssertNotEqual(FakeCards.keys[1], FakeCards.keys[0], "a fresh key, not the closed one")
        XCTAssertEqual(FakeCards.made.count, 1, "one card")
    }
}
