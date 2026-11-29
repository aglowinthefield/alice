import Foundation

/// Creates one card however many times it is tried. Every try sends the same idempotency key until the server confirms
/// a card, so trying again after a lost reply gets back the card the first try made instead of a second one, which
/// with auto pickup on would be a second paid run. The new-card sheet keeps one for as long as it is open; quick
/// capture keeps one and starts a new key after each confirmed card.
final class CardDraft {
    private var key: String?

    func create(_ api: APIClient, board: String, title: String, body: String, priority: Int? = nil, triage: Bool) async throws -> Card {
        let key = self.key ?? "ui:" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        self.key = key
        struct Create: Encodable { let title: String; let body: String; let priority: Int?; let triage: Bool; let origin = "ui"; let idempotencyKey: String }
        let card: Card = try await api.post("/boards/\(board)/cards", Create(title: title, body: body, priority: priority, triage: triage, idempotencyKey: key))
        self.key = nil
        return card
    }
}
