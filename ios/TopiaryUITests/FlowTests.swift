import XCTest

/// Drives the app against a live server. Launch environment:
///   TOPIARY_URL         server address (default http://localhost:4317)
///   TOPIARY_HTTPS_HOST  host:port of the same server behind HTTPS only, such as Tailscale Serve (skips that test when unset)
///   TOPIARY_BOARD       board id to open (use a scratch board; these tests create and move cards)
///   TOPIARY_CARD        a card in Review, for the review flows
/// testRunConfirmationCancel turns the server's run confirmation setting on for its run and restores it after.
/// Screenshots are written to /tmp/topiary-uitest-<name>.png.
final class FlowTests: XCTestCase {
    var app: XCUIApplication!

    /// The launch setting `TOPIARY_<key>`, else nil.
    static func setting(_ key: String) -> String? {
        let env = ProcessInfo.processInfo.environment
        return env["TOPIARY_\(key)"] ?? env["SIMCTL_CHILD_TOPIARY_\(key)"]
    }

    static var serverURL: String { setting("URL") ?? "http://localhost:4317" }

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        let board = Self.setting("BOARD") ?? ""
        app.launchArguments = ["-serverURL", Self.serverURL, "-startRoute", name.contains("Capture") ? "today" : "board:\(board)"]
        if name.contains("Review"), let card = Self.setting("CARD"), !card.isEmpty { app.launchArguments += ["-startCard", card] }
        app.launch()
    }

    func shot(_ name: String) {
        let data = XCUIScreen.main.screenshot().pngRepresentation
        try? data.write(to: URL(fileURLWithPath: "/tmp/topiary-uitest-\(name).png"))
    }

    func testCreateAndMoveCard() {
        let title = "UI test card \(Int(Date().timeIntervalSince1970) % 100000)"
        let new = app.buttons["New card"]
        XCTAssertTrue(new.waitForExistence(timeout: 15))
        new.tap()
        let titleField = app.textFields["What needs doing?"]
        XCTAssertTrue(titleField.waitForExistence(timeout: 5))
        titleField.tap()
        titleField.typeText(title)
        shot("1-new-card-sheet")
        app.buttons["Create"].tap()

        let tile = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 10), "created card appears on the board")
        shot("2-board-with-new-card")
        tile.tap()

        XCTAssertTrue(app.staticTexts[title].waitForExistence(timeout: 5))
        // A card you create starts in Ready.
        let triage = app.buttons["Move to Triage"]
        XCTAssertTrue(triage.waitForExistence(timeout: 5))
        shot("3-card-detail")
        triage.tap()
        XCTAssertTrue(app.staticTexts["Triage"].waitForExistence(timeout: 10), "status becomes Triage")
        shot("4-card-triage")
        app.buttons["Move to Ready"].tap()
        XCTAssertTrue(app.staticTexts["Ready"].waitForExistence(timeout: 10))
    }

    func testCreateCardInTriage() {
        let title = "UI test triage card \(Int(Date().timeIntervalSince1970) % 100000)"
        let new = app.buttons["New card"]
        XCTAssertTrue(new.waitForExistence(timeout: 15))
        new.tap()
        let titleField = app.textFields["What needs doing?"]
        XCTAssertTrue(titleField.waitForExistence(timeout: 5))
        titleField.tap()
        titleField.typeText(title)
        let triage = app.switches["Start in Triage"]
        XCTAssertTrue(triage.waitForExistence(timeout: 5))
        triage.switches.firstMatch.tap()
        XCTAssertEqual(triage.value as? String, "1", "Start in Triage is on")
        shot("triage-new-card-sheet")
        app.buttons["Create"].tap()

        let tile = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 10), "created card appears on the board")
        tile.tap()
        XCTAssertTrue(app.staticTexts[title].waitForExistence(timeout: 5))
        // A Triage card offers Move to Ready; a Ready one would offer Move to Triage.
        XCTAssertTrue(app.buttons["Move to Ready"].waitForExistence(timeout: 5), "the card starts in Triage")
        XCTAssertFalse(app.buttons["Move to Triage"].exists)
        shot("triage-card-detail")
    }

    /// Server JSON at `/api\(path)`, read straight from the server under test.
    func serverJSON(_ path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> Any {
        // The app assumes port 4317 when the address has none; URLSession would use 80 or 443.
        var url = try XCTUnwrap(URLComponents(string: "\(Self.serverURL)/api\(path)"))
        if url.port == nil { url.port = 4317 }
        var request = URLRequest(url: try XCTUnwrap(url.url))
        request.httpMethod = method
        if let body {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, _) = try await URLSession.shared.data(for: request)
        return try JSONSerialization.jsonObject(with: data)
    }

    /// Turns on run confirmation, then checks that Start Pi run warns about the server account's access, offers the
    /// trust model, and that Cancel leaves the new card Ready with no attempt. Restores the setting afterwards.
    @MainActor func testRunConfirmationCancel() async throws {
        let boardId = try XCTUnwrap(Self.setting("BOARD").flatMap { $0.isEmpty ? nil : $0 }, "set TOPIARY_BOARD to a scratch board")
        let settingsJSON = try await serverJSON("/settings")
        let settings = try XCTUnwrap(settingsJSON as? [String: Any])
        let was = settings["confirmRunStart"] as? Bool ?? false
        _ = try await serverJSON("/settings", method: "PATCH", body: ["confirmRunStart": true])
        addTeardownBlock { [self] in _ = try? await serverJSON("/settings", method: "PATCH", body: ["confirmRunStart": was]) }
        // The app reads settings when it starts, so relaunch it to pick up the change.
        app.terminate()
        app.launch()

        let title = "UI test run confirm \(Int(Date().timeIntervalSince1970) % 100000)"
        let new = app.buttons["New card"]
        XCTAssertTrue(new.waitForExistence(timeout: 15))
        new.tap()
        let titleField = app.textFields["What needs doing?"]
        XCTAssertTrue(titleField.waitForExistence(timeout: 5))
        titleField.tap()
        titleField.typeText(title)
        app.buttons["Create"].tap()
        let tile = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 10), "created card appears on the board")
        tile.tap()

        let start = app.buttons["Start Pi run"]
        XCTAssertTrue(start.waitForExistence(timeout: 5))
        start.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 5), "Start Pi run asks first")
        let warning = alert.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Topiary server account's files and credentials")).firstMatch
        XCTAssertTrue(warning.exists, "the alert says Pi runs with the server account's access")
        XCTAssertTrue(alert.buttons["What a run can do"].exists, "the alert offers the trust model")
        shot("run-confirmation")
        alert.buttons["Cancel"].tap()
        let gone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: alert)
        XCTAssertEqual(XCTWaiter.wait(for: [gone], timeout: 5), .completed, "Cancel closes the alert")

        XCTAssertTrue(app.staticTexts["Ready"].waitForExistence(timeout: 5), "the card is still Ready")
        let cardList = try await serverJSON("/boards/\(boardId)/cards")
        let card = try XCTUnwrap((cardList as? [[String: Any]])?.first { $0["title"] as? String == title }, "the card is on TOPIARY_BOARD")
        XCTAssertEqual(card["status"] as? String, "ready", "Cancel started nothing")
        XCTAssertEqual(card["attempts"] as? Int ?? 0, 0, "no attempt was made")
    }

    /// Captures on the TOPIARY_BOARD board from Today and checks with the server that it landed there in Triage.
    @MainActor func testCaptureInTriage() async throws {
        let boardId = try XCTUnwrap(Self.setting("BOARD").flatMap { $0.isEmpty ? nil : $0 }, "set TOPIARY_BOARD to a scratch board")
        let boardList = try await serverJSON("/boards")
        let boards = try XCTUnwrap(boardList as? [[String: Any]])
        let repo = try XCTUnwrap(boards.first { $0["id"] as? String == boardId }?["repo"] as? String, "TOPIARY_BOARD is on the server")
        let name = URL(fileURLWithPath: repo).lastPathComponent
        XCTAssertEqual(boards.filter { URL(fileURLWithPath: $0["repo"] as? String ?? "").lastPathComponent == name }.count, 1, "the capture menu picks boards by name, so it must be unique")

        let menu = app.buttons["capture-board"]
        XCTAssertTrue(menu.waitForExistence(timeout: 15))
        if !menu.label.contains(name) {
            menu.tap()
            let item = app.buttons[name].firstMatch
            XCTAssertTrue(item.waitForExistence(timeout: 5), "\(name) is in the capture menu")
            item.tap()
        }
        let chosen = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", name), object: menu)
        XCTAssertEqual(XCTWaiter.wait(for: [chosen], timeout: 5), .completed, "capture targets \(name)")

        let title = "UI test capture \(Int(Date().timeIntervalSince1970) % 100000)"
        let field = app.textFields["What needs doing?"]
        field.tap()
        field.typeText(title)
        let triage = app.descendants(matching: .any)["capture-triage"].firstMatch
        XCTAssertTrue(triage.waitForExistence(timeout: 5))
        triage.tap()
        let on = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == 'On'"), object: triage)
        XCTAssertEqual(XCTWaiter.wait(for: [on], timeout: 5), .completed, "Triage is on")
        shot("capture-triage")
        app.buttons["Add"].tap()
        // The toast names the lane the server put the card in.
        let toast = app.staticTexts.containing(NSPredicate(format: "label == %@", "Added to \(name) Triage")).firstMatch
        XCTAssertTrue(toast.waitForExistence(timeout: 10), "the card was added to Triage")
        shot("capture-triage-added")
        let cardList = try await serverJSON("/boards/\(boardId)/cards")
        let cards = try XCTUnwrap(cardList as? [[String: Any]])
        XCTAssertEqual(cards.first { $0["title"] as? String == title }?["status"] as? String, "triage", "the card is in Triage on TOPIARY_BOARD")
    }

    func testChatTab() {
        XCTAssertTrue(app.buttons["Chat"].waitForExistence(timeout: 15))
        app.buttons["Chat"].tap()
        sleep(2)
        shot("5-chat")
    }

    func testSearch() {
        let search = app.buttons["Search"]
        XCTAssertTrue(search.waitForExistence(timeout: 15))
        search.tap()
        let field = app.textFields["Search cards"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap(); field.typeText("onboarding")
        sleep(1)
        shot("6-search")
        XCTAssertTrue(app.staticTexts["Write onboarding copy"].exists)
    }

    /// Needs TOPIARY_CARD: a card in Review whose diff adds a line containing "Hello from Topiary iOS".
    func testReviewCommentAndApprove() throws {
        try XCTSkipIf((Self.setting("CARD") ?? "").isEmpty, "TOPIARY_CARD not set")
        let reviewTab = app.buttons["Review"]
        XCTAssertTrue(reviewTab.waitForExistence(timeout: 15))
        reviewTab.tap()
        let line = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@ OR label BEGINSWITH %@", "Hello from", "Goodbye")).firstMatch
        _ = line.waitForExistence(timeout: 10)
        shot("7-review-diff")
        XCTAssertTrue(line.exists, "diff shows the added line")
        line.tap()
        let box = app.textFields.matching(NSPredicate(format: "placeholderValue BEGINSWITH %@", "Comment on line")).firstMatch
        XCTAssertTrue(box.waitForExistence(timeout: 5))
        box.tap(); box.typeText("Looks good")
        app.buttons["Add comment"].tap()
        XCTAssertTrue(app.staticTexts["Looks good"].waitForExistence(timeout: 10), "comment appears")
        shot("8-review-comment")
        app.buttons["Approve and merge"].tap()
        app.alerts.buttons["Continue"].tap()
        XCTAssertTrue(app.staticTexts["Done"].waitForExistence(timeout: 30), "card is merged and Done")
        shot("9-merged")
    }

    /// Needs TOPIARY_CARD: a card in Review. Requests changes with a comment; the card goes back to Running.
    func testReviewRequestChanges() throws {
        try XCTSkipIf((Self.setting("CARD") ?? "").isEmpty, "TOPIARY_CARD not set")
        XCTAssertTrue(app.buttons["Review"].waitForExistence(timeout: 15))
        app.buttons["Review"].tap()
        let line = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Goodbye")).firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 10))
        line.tap()
        let box = app.textFields.matching(NSPredicate(format: "placeholderValue BEGINSWITH %@", "Comment on line")).firstMatch
        XCTAssertTrue(box.waitForExistence(timeout: 5))
        box.tap(); box.typeText("Make it shout: uppercase please")
        app.buttons["Add comment"].tap()
        let request = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Request changes")).firstMatch
        XCTAssertTrue(request.waitForExistence(timeout: 10))
        request.tap()
        XCTAssertTrue(app.staticTexts["Running"].waitForExistence(timeout: 15), "card runs again")
        shot("10-request-changes")
    }

    func testChatSend() {
        XCTAssertTrue(app.buttons["Chat"].waitForExistence(timeout: 15))
        app.buttons["Chat"].tap()
        XCTAssertTrue(app.buttons.matching(identifier: "New chat").firstMatch.waitForExistence(timeout: 5))
        app.buttons.matching(identifier: "New chat").allElementsBoundByIndex.last!.tap()
        let field = app.descendants(matching: .any).matching(identifier: "Message").firstMatch
        _ = field.waitForExistence(timeout: 10)
        XCTAssertTrue(field.exists)
        sleep(2); field.tap(); sleep(1); field.typeText("Reply with exactly the word pong")
        app.buttons["Send"].tap()
        let sent = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "exactly the word pong")).firstMatch
        _ = sent.waitForExistence(timeout: 10)
        shot("11-chat-sent")
        XCTAssertTrue(sent.exists, "message shown")
        let pong = app.descendants(matching: .any).matching(NSPredicate(format: "label ==[c] %@", "pong")).firstMatch
        XCTAssertTrue(pong.waitForExistence(timeout: 90), "assistant replies")
        shot("12-chat-reply")
    }

    /// A bad address must keep the typed text and show an error; a good one must connect.
    func testConnectScreen() throws {
        let server = try XCTUnwrap(URL(string: Self.serverURL), "TOPIARY_URL is a URL")
        let host = try XCTUnwrap(server.host, "TOPIARY_URL has a host")
        // A bare host checks that 4317 is the default port; a server on another port needs its full address.
        let address = server.port == nil || server.port == 4317 ? host : Self.serverURL
        app.terminate()
        app = XCUIApplication()
        app.launchArguments = ["-serverURL", ""]
        app.launch()
        let field = app.textFields["host:4317"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        sleep(1); field.tap(); sleep(1); field.typeText("nowhere.invalid:4317")
        app.buttons["Connect"].tap()
        XCTAssertTrue(app.staticTexts["Can't connect"].waitForExistence(timeout: 40), "error shown")
        XCTAssertEqual(field.value as? String, "nowhere.invalid:4317", "input kept")
        shot("13-connect-error")
        field.clearAndType(address)
        app.buttons["Connect"].tap()
        XCTAssertTrue(app.staticTexts["Today"].waitForExistence(timeout: 20), "connected")
    }

    /// An address without a scheme must reach an HTTPS-only server (TOPIARY_HTTPS_HOST, such as Tailscale Serve on port 4318).
    func testConnectHTTPSWithoutScheme() throws {
        guard let httpsHost = Self.setting("HTTPS_HOST"), !httpsHost.isEmpty else { throw XCTSkip("set TOPIARY_HTTPS_HOST") }
        app.terminate()
        app = XCUIApplication()
        app.launchArguments = ["-serverURL", ""]
        app.launch()
        let field = app.textFields["host:4317"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        sleep(1); field.tap(); sleep(1); field.typeText(httpsHost)
        app.buttons["Connect"].tap()
        XCTAssertTrue(app.staticTexts["Today"].waitForExistence(timeout: 20), "connected over HTTPS")
    }
}

extension XCUIElement {
    func clearAndType(_ text: String) {
        tap()
        if let current = value as? String { typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count)) }
        typeText(text)
    }
}
