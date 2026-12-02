import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubSync, findCardPullRequests, maxCheckPages, prsPerQuery } from "../server/github.js";
import { fixture as githubFixture, type Fixture, git, reviewedCard, approve, externalRow } from "./github-pr-fixture.js";

// Each sync reads every card's PR in one GraphQL query: by number for a card with a recorded or linked PR, by
// `topiary/<card>` for the rest.

// Measure PR polling on its own, without automatic merging's independent live main check.
function fixture() {
  const f = githubFixture();
  f.board.setAutoMerge(f.repoBoard.id, false);
  return f;
}

/** The gh calls one sync makes, leaving out the cached sign-in check. */
async function syncCalls(f: Fixture) {
  const before = f.calls().length;
  await f.sync.syncBoard(f.repoBoard.id);
  return f.calls().slice(before).filter(call => call[0] !== "--version" && call[0] !== "auth");
}

test("github-pr: a sync makes one GitHub call however many card PRs the board has", async () => {
  const f = fixture();
  try {
    const first = await reviewedCard(f, "First");
    await approve(f, first.id);
    const pushed = (id: string) => git(f.origin, "rev-parse", `refs/heads/topiary/${id}`);
    const open = (id: string, pr: object) => ({ ...pr, headRefOid: pushed(id), mergeable: "MERGEABLE", statusCheckRollup: [{ name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS" }] });
    f.setPrs(f.prs().map(pr => open(first.id, pr)));
    const one = await syncCalls(f);
    assert.equal(one.length, 1, JSON.stringify(one));
    assert.equal(one[0][1], "graphql");

    const others = [await reviewedCard(f, "Second"), await reviewedCard(f, "Third")];
    for (const card of others) await approve(f, card.id);
    f.setPrs(f.prs().map(pr => open(pr.headRefName.slice("topiary/".length), pr)));
    const three = await syncCalls(f);
    assert.equal(three.length, one.length, `the same calls for three cards as for one: ${JSON.stringify(three.map(call => call.slice(0, 2)))}`);
    for (const card of [first, ...others]) {
      const current = f.board.getCard(card.id)!;
      assert.equal(current.prState, "OPEN");
      assert.equal(current.prChecks, "passing");
      assert.equal(current.prError ?? "", "");
    }
  } finally { f.cleanup(); }
});

test("github-pr: a card links its PR however many newer PRs the repository has", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    assert.equal(card.prNumber, null);
    const pr = (number: number, branch: string) => ({ number, url: `https://github.com/acme/widgets/pull/${number}`, state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: branch, headRefOid: "", statusCheckRollup: [] });
    // prs.json is oldest first: the card's PR, then 300 newer PRs from other branches.
    f.setPrs([pr(5, `topiary/${card.id}`), ...Array.from({ length: 300 }, (_, i) => pr(6 + i, `feature/${i}`))]);
    await f.sync.syncBoard(f.repoBoard.id);
    const current = f.board.getCard(card.id)!;
    assert.equal(current.prNumber, 5);
    assert.equal(current.prState, "OPEN");
  } finally { f.cleanup(); }
});

test("github-pr: a PR GitHub can't find fails only its own card; the rest of the query still settles", async () => {
  const f = fixture();
  try {
    const missing = await reviewedCard(f, "Linked to a missing PR");
    f.board.setPullRequestOverride(missing.id, "https://github.com/acme/widgets/pull/9");
    const open = await reviewedCard(f, "Open one");
    await approve(f, open.id);
    f.setPrs(f.prs().map(pr => ({ ...pr, statusCheckRollup: [{ conclusion: "FAILURE" }] })));
    const calls = await syncCalls(f);
    assert.equal(calls.length, 1, "partial data is used, not retried card by card");
    assert.equal(f.board.getBoard(f.repoBoard.id)?.integrationError, "");
    assert.match(f.board.getCard(missing.id)?.prError ?? "", /Could not resolve to a PullRequest with the number of 9/);
    const current = f.board.getCard(open.id)!;
    assert.equal(current.prNumber, 100);
    assert.equal(current.prChecks, "failing");
    assert.equal(current.prError ?? "", "");
  } finally { f.cleanup(); }
});

test("github-pr: a card with a recorded PR settles that PR, even when a newer PR shares its branch", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    f.setPrs([
      { ...pr, statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "FAILURE" }] },
      { ...pr, number: 101, url: "https://github.com/acme/widgets/pull/101", statusCheckRollup: [{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }] },
    ]);
    const [query] = await syncCalls(f);
    assert.ok(query.includes("-F") && query.includes("p0=100"), "looked up by its number, not its branch");
    const current = f.board.getCard(card.id)!;
    assert.equal(current.prNumber, 100);
    assert.equal(current.prChecks, "failing");
  } finally { f.cleanup(); }
});

test("github-pr: a review GitHub fails to return leaves that card's comment cursor alone and its CI still settles, without retrying the healthy PR", async () => {
  const f = fixture();
  try {
    const broken = await reviewedCard(f, "Broken reviews");
    await approve(f, broken.id);
    const healthy = await reviewedCard(f, "Healthy");
    await approve(f, healthy.id);
    const done = new Date(Date.now() - 1000).toISOString();
    f.setPrs(f.prs().map(pr => ({ ...pr, headRefOid: git(f.origin, "rev-parse", `refs/heads/${pr.headRefName}`),
      statusCheckRollup: [{ name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done }],
      ...pr.headRefName === `topiary/${broken.id}` ? { reviewsError: true } : {} })));
    const sentBack: string[] = [];
    const sync = new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { sentBack.push(card.id); });
    const before = f.calls().length;
    await sync.syncBoard(f.repoBoard.id);
    const queries = f.calls().slice(before).filter(call => call[1] === "graphql");
    assert.equal(queries.length, 1, `one query, no per-card retry: ${JSON.stringify(queries.map(call => call.filter(arg => /^p\d+=/.test(arg))))}`);
    assert.equal(f.board.getBoard(f.repoBoard.id)?.integrationError, "");
    const brokenNow = f.board.getCard(broken.id)!, healthyNow = f.board.getCard(healthy.id)!;
    assert.equal(brokenNow.prState, "OPEN");
    assert.equal(brokenNow.prChecks, "failing", "CI is read from the fields that succeeded");
    assert.equal(brokenNow.prCommentsSeen, null, "unread comments don't move the cursor");
    assert.equal(healthyNow.prChecks, "failing");
    assert.ok(healthyNow.prCommentsSeen, "the healthy PR's comments were read");
    assert.deepEqual(sentBack.sort(), [broken.id, healthy.id].sort(), "both failing PRs still went back for a CI fix");
  } finally { f.cleanup(); }
});

test("github-pr: checks past the first 100 are read before CI is judged", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs();
    const passing = Array.from({ length: 100 }, (_, i) => ({ name: `check ${i}`, workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-01-01T00:00:00Z" }));
    const lint = { name: "lint", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-01-01T00:00:00Z" };
    f.setPrs([{ ...pr, statusCheckRollup: [...passing, lint] }]);
    const calls = await syncCalls(f);
    assert.deepEqual(calls.map(call => call.some(arg => /^c\d+=/.test(arg)) ? "page" : "query"), ["query", "page"]);
    assert.equal(f.board.getCard(card.id)?.prChecks, "failing", "a failure on the second page counts");

    // A rerun on the second page that passed replaces the failure on the first.
    f.setPrs([{ ...pr, statusCheckRollup: [lint, ...passing, { ...lint, conclusion: "SUCCESS", startedAt: "2026-01-01T01:00:00Z" }] }]);
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(f.board.getCard(card.id)?.prChecks, "passing");
  } finally { f.cleanup(); }
});

test("github-pr: a board with more cards than one query holds splits them, and a case-variant link shares the board's query", async () => {
  const f = fixture();
  try {
    const cards = Array.from({ length: prsPerQuery + 5 }, (_, i) => f.board.createCard({ title: `Card ${i}`, body: "", repo: f.repo }));
    let before = f.calls().length;
    const found = await findCardPullRequests(f.github, "acme/widgets", cards);
    const queries = f.calls().slice(before).filter(call => call[1] === "graphql");
    assert.equal(queries.length, 2);
    assert.ok(queries.every(call => call.filter(arg => /^p\d+=/.test(arg)).length <= prsPerQuery), "no query asks for more than prsPerQuery PRs");
    assert.equal(found.size, cards.length);

    const linked = f.board.setPullRequestOverride(cards[0].id, "https://github.com/Acme/Widgets/pull/9");
    f.setPrs([
      { number: 9, url: "https://github.com/Acme/Widgets/pull/9", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: "feature/x", statusCheckRollup: [] },
      { number: 10, url: "https://github.com/acme/widgets/pull/10", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: `topiary/${cards[1].id}`, statusCheckRollup: [] },
    ]);
    before = f.calls().length;
    const both = await findCardPullRequests(f.github, "acme/widgets", [linked, cards[1]]);
    const calls = f.calls().slice(before);
    assert.equal(calls.length, 1, "one query for both spellings");
    assert.ok(calls[0].includes("owner=acme") && calls[0].includes("name=widgets"), "under the board's own spelling");
    assert.deepEqual([linked.id, cards[1].id].map(id => (both.get(id) as { number?: number } | undefined)?.number), [9, 10]);
  } finally { f.cleanup(); }
});

/** The sync's GraphQL calls, out of the calls made since `before`. */
const graphqlSince = (f: Fixture, before: number) => f.calls().slice(before).filter(call => call[1] === "graphql");
/** A sync that sends cards back, as the server's does, recording which. */
const reworkingSync = (f: Fixture, sentBack: string[] = []) => new GitHubSync(f.board, f.data, f.github, undefined, 60_000, card => { sentBack.push(card.id); });
/** Points each PR at its pushed branch tip, so the sync treats the card worktree as holding the PR head. */
const pushedHeads = (f: Fixture) => f.prs().map(pr => ({ ...pr, headRefOid: git(f.origin, "rev-parse", `refs/heads/${pr.headRefName}`) }));
const failing = () => { const done = new Date(Date.now() - 1000).toISOString(); return [{ name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", startedAt: done, completedAt: done }]; };

test("github-pr: after the board's remote changes, a recorded PR number is not read in the new repository", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const [pr] = f.prs(), worktree = join(f.data, "worktrees", card.id);
    f.board.setRemoteUrl(f.repoBoard.id, "https://github.com/acme/gadgets");
    // The new repository's #100 is someone else's PR, merged, with its merge commit already on origin/main.
    const merge = f.landUpstream("unrelated.txt");
    f.setPrs([{ ...pr, repo: "acme/widgets" }, { number: 100, url: "https://github.com/acme/gadgets/pull/100", state: "MERGED", mergedAt: new Date().toISOString(),
      mergeCommit: { oid: merge }, headRefName: "feature/unrelated", headRefOid: merge, statusCheckRollup: [], repo: "acme/gadgets" }]);
    const [query] = (await syncCalls(f)).filter(call => call[1] === "graphql");
    assert.ok(query.includes("name=gadgets") && query.includes(`p0=topiary/${card.id}`), "the card's branch is looked up in the new repository");
    const current = f.board.getCard(card.id)!;
    assert.equal(current.status, "review");
    assert.equal(externalRow(f, card.id), undefined, "no merge recorded");
    assert.ok(existsSync(worktree), "the unmerged worktree is kept (delivery/I3)");
    assert.equal(git(f.repo, "branch", "--list", "--format=%(refname:short)", `topiary/${card.id}`), `topiary/${card.id}`, "and its branch");
  } finally { f.cleanup(); }
});

test("github-pr: comments with a list GitHub left incomplete count as unread, and the cursor stays put", async () => {
  const f = fixture();
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    f.setPrs(pushedHeads(f));
    const sync = reworkingSync(f);
    const at = new Date().toISOString(), comment = (id: string, body: string) => ({ id, createdAt: at, authorAssociation: "OWNER", author: { login: "owner" }, body });
    const thread = (comments: unknown, reviews: unknown) => writeFileSync(join(f.ghDir, "pr-comments.json"), JSON.stringify({ data: { repository: { pullRequest: { comments, reviews } } } }));
    const review = (comments: unknown) => ({ ...comment("R1", "/topiary see inline"), createdAt: undefined, submittedAt: at, comments });
    for (const [what, comments, reviews] of [
      ["reviews.nodes is null", { nodes: [comment("C1", "/topiary fix this")] }, { nodes: null }],
      ["a review is null", { nodes: [comment("C1", "/topiary fix this")] }, { nodes: [null] }],
      ["a review's inline comments are null", { nodes: [] }, { nodes: [review({ nodes: null })] }],
      ["an issue comment is null", { nodes: [null] }, { nodes: [] }],
    ] as const) {
      thread(comments, reviews);
      await sync.syncBoard(f.repoBoard.id);
      assert.equal(f.board.getCard(card.id)?.prCommentsSeen, null, what);
      assert.equal(f.board.getCiFeedback(card.id), undefined, `${what}: nothing sent back`);
    }
    thread({ nodes: [] }, { nodes: [review({ nodes: [] })] });
    await sync.syncBoard(f.repoBoard.id);
    assert.ok(f.board.getCard(card.id)?.prCommentsSeen, "a complete thread is read");
  } finally { f.cleanup(); }
});

test("github-pr: a PR whose own query times out is read again without its comments, so its CI still settles", async () => {
  const f = fixture();
  try {
    const slow = await reviewedCard(f, "Slow comments");
    await approve(f, slow.id);
    const healthy = await reviewedCard(f, "Healthy");
    await approve(f, healthy.id);
    f.setPrs(pushedHeads(f).map(pr => ({ ...pr, statusCheckRollup: failing(), ...pr.number === 100 ? { commentsTimeout: true } : {} })));
    const sentBack: string[] = [], before = f.calls().length;
    await reworkingSync(f, sentBack).syncBoard(f.repoBoard.id);
    const queries = graphqlSince(f, before), light = queries.filter(call => !call.some(arg => arg.includes("comments(last")));
    assert.equal(queries.length, 4, "the board query, each card alone, then the slow one without comments");
    assert.equal(light.length, 1);
    assert.ok(light[0].includes("p0=100"));
    assert.equal(f.board.getBoard(f.repoBoard.id)?.integrationError, "");
    const slowNow = f.board.getCard(slow.id)!, healthyNow = f.board.getCard(healthy.id)!;
    assert.equal(slowNow.prChecks, "failing");
    assert.equal(slowNow.prError ?? "", "");
    assert.equal(slowNow.prCommentsSeen, null, "comments it could not read leave the cursor put");
    assert.ok(healthyNow.prCommentsSeen);
    assert.deepEqual(sentBack.sort(), [slow.id, healthy.id].sort(), "both still go back for a CI fix");
  } finally { f.cleanup(); }
});

test("github-pr: later pages of checks for several PRs come in one call, and a failed page keeps only that card's last CI state", async () => {
  const f = fixture();
  try {
    const first = await reviewedCard(f, "First");
    await approve(f, first.id);
    const second = await reviewedCard(f, "Second");
    await approve(f, second.id);
    const checks = (last: string) => [...Array.from({ length: 149 }, (_, i) => ({ name: `check ${i}`, workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS" })),
      { name: "last", workflowName: "CI", status: "COMPLETED", conclusion: last }];
    const [one, two] = f.prs();
    f.setPrs([{ ...one, statusCheckRollup: checks("SUCCESS") }, { ...two, statusCheckRollup: checks("SUCCESS") }]);
    let before = f.calls().length;
    await f.sync.syncBoard(f.repoBoard.id);
    const queries = graphqlSince(f, before);
    assert.equal(queries.length, 2, "one query, then one call for both PRs' second pages");
    assert.equal(queries[1].filter(arg => /^c\d+=/.test(arg)).length, 2);
    assert.deepEqual([first.id, second.id].map(id => f.board.getCard(id)?.prChecks), ["passing", "passing"]);

    // Both now fail on page two, but GitHub fails the first PR's page.
    f.setPrs([{ ...one, statusCheckRollup: checks("FAILURE"), checksPageFail: true }, { ...two, statusCheckRollup: checks("FAILURE") }]);
    before = f.calls().length;
    await f.sync.syncBoard(f.repoBoard.id);
    assert.equal(graphqlSince(f, before).length, 2);
    const firstNow = f.board.getCard(first.id)!;
    assert.equal(firstNow.prChecks, "passing", "a page GitHub failed is not read as a shorter list");
    assert.match(firstNow.prError ?? "", /could not list the checks past the first 100/);
    assert.equal(f.board.getCard(second.id)?.prChecks, "failing");
  } finally { f.cleanup(); }
});

test("github-pr: paging through checks stops at its bound and calls the checks unreadable", async () => {
  const f = fixture();
  try {
    f.setPrs([{ number: 7, url: "https://github.com/acme/widgets/pull/7", state: "OPEN", mergedAt: null, mergeCommit: null, headRefName: "feature/huge",
      statusCheckRollup: Array.from({ length: (maxCheckPages + 2) * 100 }, (_, i) => ({ name: `check ${i}`, status: "COMPLETED", conclusion: "SUCCESS" })) }]);
    const before = f.calls().length;
    const [pr] = await f.github.cardPullRequests("acme/widgets", [7]);
    assert.equal(graphqlSince(f, before).length, 1 + maxCheckPages);
    assert.ok(pr && !(pr instanceof Error));
    assert.equal(pr.statusCheckRollup, undefined);
    assert.match(pr.checksError ?? "", /more than 1100/);
  } finally { f.cleanup(); }
});

test("github-pr: a GraphQL response body never reaches a card error or the log", async () => {
  const f = fixture();
  const logged: string[] = [];
  for (const level of ["log", "error", "warn", "info", "debug"] as const) mock.method(console, level, (...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  try {
    const card = await reviewedCard(f);
    await approve(f, card.id);
    const secret = "PRIVATE pending review text ";
    for (const [what, repeat, exit, why] of [
      ["unparseable output from a failed call", 3, 1, /gh exited with code 1/],
      ["output past the 16 MB buffer", Math.ceil(17 * 1024 * 1024 / secret.length), 0, /printed more than 16 MB/],
    ] as const) {
      writeFileSync(join(f.ghDir, "graphql-body.json"), JSON.stringify({ body: secret, repeat, exit }));
      logged.length = 0;
      await f.sync.syncBoard(f.repoBoard.id);
      const error = f.board.getCard(card.id)?.prError ?? "";
      assert.match(error, why, what);
      assert.ok(!error.includes("PRIVATE"), `${what}: not in the card error`);
      assert.ok(logged.length && !logged.some(line => line.includes("PRIVATE")), `${what}: not in the log`);
    }
    rmSync(join(f.ghDir, "graphql-body.json"));
  } finally { mock.restoreAll(); f.cleanup(); }
});
