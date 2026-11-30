import Foundation

/// Creates one card however many times it is tried. A try repeats an unconfirmed earlier try's idempotency key only
/// when it sends the same fields to the same board, so trying again after a lost reply gets back the card the first
/// try made instead of a second one, which with auto pickup on would be a second paid run. When the draft was edited in
/// between, the earlier try is settled first: the board returns the card it made, or closes its key so a request still
/// on its way makes none. If it made a card, `create` throws `MadeEarlier` naming that card and sends nothing, so the
/// sheet or capture stays open with the edits; if not, the edited draft gets a new key. Once settling starts, later
/// tries settle again until a reply arrives, even with the original fields back, since the key may be closed. The
/// new-card sheet keeps one for as long as it is open; quick capture keeps one and starts a new key after each
/// confirmed card. src/api.ts CardDraft does the same on the web.
final class CardDraft {
    /// What a create sends besides its key.
    private struct Fields: Equatable { let title: String; let body: String; let priority: Int?; let triage: Bool }
    /// The try whose create is unconfirmed, and whether settling it has started.
    private struct Sent { let key: String; let board: String; let fields: Fields; var settling = false }
    private var sent: Sent?

    /// The try before the draft's edits made this card.
    struct MadeEarlier: LocalizedError {
        let card: Card
        var errorDescription: String? {
            "“\(card.title)” was created before your edits and is in \(card.status.label) now. Try again to add this draft as another card."
        }
    }

    func create(_ api: APIClient, board: String, title: String, body: String, priority: Int? = nil, triage: Bool) async throws -> Card {
        let fields = Fields(title: title, body: body, priority: priority, triage: triage)
        if let earlier = sent, earlier.settling || earlier.board != board || earlier.fields != fields {
            // Set before the request: if its reply is lost, the server may have closed the key already.
            sent?.settling = true
            struct Resolve: Encodable { let idempotencyKey: String }
            struct Resolved: Decodable { let card: Card? }
            let resolved: Resolved = try await api.post("/boards/\(earlier.board)/resolve-create", Resolve(idempotencyKey: earlier.key))
            sent = nil
            if let card = resolved.card { throw MadeEarlier(card: card) }
        }
        let key = sent?.key ?? "ui:" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        sent = Sent(key: key, board: board, fields: fields)
        struct Create: Encodable { let title: String; let body: String; let priority: Int?; let triage: Bool; let origin = "ui"; let idempotencyKey: String }
        let card: Card = try await api.post("/boards/\(board)/cards", Create(title: title, body: body, priority: priority, triage: triage, idempotencyKey: key))
        sent = nil
        return card
    }
}
