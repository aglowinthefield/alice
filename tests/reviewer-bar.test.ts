import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../server/board.js";
import { Integration } from "../server/integration.js";
import { AutoReview, acceptanceCriteria, reviewerPrompt, reviewerVerdict } from "../server/auto-review.js";
import { followUps, keyFollowUps, reviewerFollowUps } from "../src/follow-ups.js";

const settle = (verdict: string) => [
  JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "openai-codex", model: "gpt-5.5", stopReason: "stop", content: [{ type: "text", text: verdict }] } }),
  JSON.stringify({ type: "agent_settled", aborted: false }), "",
].join("\n");
const verdict = (value: object) => reviewerVerdict(settle(JSON.stringify(value)));

const criteriaCard = {
  title: "Response schemas and a contract test",
  body: "Add response schemas.\n\nAcceptance criteria:\n- AC1: every route has a response schema\n- AC2: a contract test checks the generated OpenAPI\n\n## Context\nThe OpenAPI document is generated at build time.",
};
const openCard = { title: "Make the button blue", body: "It should look nice." };

test("a verdict may carry follow-ups with any verdict, trimmed, titles capped like a report's", () => {
  const item = { title: "  Match OpenAPI to what the server enforces  ", body: "  Audit every route  " };
  assert.deepEqual(verdict({ verdict: "approve", reason: "AC1 met; AC2 met", followUps: [item] }),
    { verdict: "approve", reason: "AC1 met; AC2 met", followUps: [{ title: "Match OpenAPI to what the server enforces", body: "Audit every route" }] });
  assert.deepEqual(verdict({ verdict: "needs_human", reason: "x", humanChecks: ["Look"], followUps: [item] }).followUps?.length, 1);
  const sendBack = verdict({ verdict: "request_changes", reason: "AC2 not met", changes: [{ path: "a.ts", comment: "Add the test" }], followUps: [item] });
  assert.deepEqual(sendBack.changes, [{ path: "a.ts", comment: "Add the test" }]);
  assert.equal(sendBack.followUps?.[0].body, "Audit every route", "follow-ups never become changes");
  assert.deepEqual(verdict({ verdict: "approve", reason: "x", followUps: [{ key: " follow-up:r:2 ", title: "t", body: "b" }] }).followUps, [{ title: "t", body: "b", key: "follow-up:r:2" }],
    "a repeated suggestion names the key it had");
  assert.deepEqual(verdict({ verdict: "approve", reason: "x", followUps: [] }), { verdict: "approve", reason: "x" }, "an empty list means none");
  assert.equal(verdict({ verdict: "approve", reason: "x", followUps: [{ title: "t".repeat(200), body: "b" }] }).followUps?.[0].title, `${"t".repeat(117)}...`);
  assert.equal(verdict({ verdict: "approve", reason: "x", followUps: Array.from({ length: 25 }, (_, i) => ({ title: `t${i}`, body: "b" })) }).followUps?.length, 20,
    "no more than a run report can list");
});

test("a verdict with malformed follow-ups is rejected", () => {
  for (const bad of [
    "\"x\"", "{}", "[\"just text\"]", "[null]", "[[]]", "[{\"title\":\"t\"}]", "[{\"body\":\"b\"}]", "[{\"title\":\" \",\"body\":\"b\"}]",
    "[{\"title\":\"t\",\"body\":\"\"}]", "[{\"title\":1,\"body\":\"b\"}]", "[{\"title\":\"t\",\"body\":\"b\",\"path\":\"a.ts\"}]",
    "[{\"title\":\"t\",\"body\":\"b\",\"key\":3}]", "[{\"title\":\"t\",\"body\":\"b\",\"key\":\" \"}]",
  ]) assert.throws(() => reviewerVerdict(settle(`{"verdict":"approve","reason":"x","followUps":${bad}}`)), /invalid or ambiguous/, bad);
});

test("a card's acceptance criteria are its whole criteria section and every numbered AC line", () => {
  assert.equal(acceptanceCriteria(criteriaCard.body), "- AC1: every route has a response schema\n- AC2: a contract test checks the generated OpenAPI");
  assert.equal(acceptanceCriteria("## Acceptance criteria\n- one\n- two\n## Out of scope\n- three"), "- one\n- two");
  assert.equal(acceptanceCriteria("**Done when:** the build passes"), "the build passes");
  assert.equal(acceptanceCriteria("Do it.\n\nAC1: the parser keeps line numbers\nAC2: the prompt quotes them\n  even when long\n\nNotes follow."),
    "AC1: the parser keeps line numbers\nAC2: the prompt quotes them\n  even when long", "standalone AC lines with no heading");
  assert.equal(acceptanceCriteria("## Acceptance criteria\n### API\n- returns 404\n### UI\n- shows an error\n## Context\n- none"),
    "### API\n- returns 404\n### UI\n- shows an error", "nested headings stay in the section");
  assert.equal(acceptanceCriteria("### Acceptance\n1. first\n\nTests:\n- unit\n## Next"), "1. first\n\nTests:\n- unit", "a label under a heading stays in its section");
  assert.equal(acceptanceCriteria("## Goal\nFix it.\n\n- AC3: the retry is capped\n\n## Acceptance criteria\n- AC1: done"), "- AC3: the retry is capped\n\n- AC1: done",
    "an AC line outside the section counts too");
  assert.equal(acceptanceCriteria("Write the template:\n\n```md\n## Acceptance criteria\n- AC1: example\n```\n"), null, "a heading or AC line inside fenced code is an example");
  assert.equal(acceptanceCriteria("## Acceptance criteria\n- returns:\n```json\n{\"ok\": true}\n## not a heading\n```\n- logs it\n## Context"),
    "- returns:\n```json\n{\"ok\": true}\n## not a heading\n```\n- logs it", "a fence inside the section is kept and never ends it");
  assert.equal(acceptanceCriteria("Example:\n````md\n```js\nx\n```\n## Acceptance criteria\nAC1: example only\n````\nThe end."), null,
    "a fence closes only on its own marker, so a four-backtick example may hold a three-backtick one");
  assert.equal(acceptanceCriteria("AC1: returns the error body\n  ```json\n  {\"error\": \"nope\"}\n  ```\nAC2: logs it"),
    "AC1: returns the error body\n  ```json\n  {\"error\": \"nope\"}\n  ```\nAC2: logs it", "an indented fence continues its criterion");
  assert.equal(acceptanceCriteria("AC1: returns\n```json\n{\"a\": 1}\n```\n\nMore prose."), "AC1: returns\n```json\n{\"a\": 1}\n```", "so does a fence right below it");
  assert.equal(acceptanceCriteria("Do the thing.\n\n**Done when** the lane shows the count."), "the lane shows the count.");
  assert.equal(acceptanceCriteria("Do the thing.\n\n- [ ] The count updates\n- [x] The badge hides at zero\n\nNotes."), "- [ ] The count updates\n- [x] The badge hides at zero",
    "an outcome checklist");
  assert.equal(acceptanceCriteria("## Criteria\n- AC1: the badge hides at zero."), "- AC1: the badge hides at zero.");
  const long = Array.from({ length: 300 }, (_, i) => `- AC${i + 1}: route ${i} returns its schema`).join("\n");
  assert.equal(acceptanceCriteria(`## Acceptance criteria\n${long}`), long, "a long section is kept whole");
  assert.equal(acceptanceCriteria(openCard.body), null);
  assert.equal(acceptanceCriteria("Acceptance of this change depends on design."), null, "prose that starts with the word is not a heading");
  assert.equal(acceptanceCriteria("## Acceptance criteria\n\n## Notes\n- n"), null, "an empty section is no criteria");
});

test("with acceptance criteria the prompt carries them and sets the bar for request_changes and approve", () => {
  const prompt = reviewerPrompt(criteriaCard, "DIFF");
  assert.match(prompt, /Acceptance criteria, from the card body:\n- AC1: every route has a response schema\n- AC2: a contract test checks the generated OpenAPI/);
  // AC1: judge against them and report each.
  assert.match(prompt, /in your reason say which criteria you checked and whether each is met/);
  // AC2: request_changes only for these, approve otherwise.
  assert.match(prompt, /Use request_changes only for one of these, when the implementing agent can fix it without a human decision: an acceptance criterion that is not met, a regression, a broken persona invariant, a failing check, or a bug the diff introduces\. With request_changes the object must also carry/);
  assert.match(prompt, /When every acceptance criterion is met and none of those apply, the verdict is approve/);
  // AC3: everything else is a follow-up.
  assert.match(prompt, /goes in "followUps":\[\{"title":"short title","body":"[^"]+"\}\], at most 10 items, never in "changes"/);
  assert.doesNotMatch(prompt, /missing tests, and changes unrelated to the card/, "a missing test the criteria do not ask for is not a send-back");
  assert.doesNotMatch(prompt, /This is a re-review/, "a first review is not a re-review");

  const standalone = reviewerPrompt({ title: "t", body: "Do it.\n\nAC1: the parser keeps line numbers\nAC2: the prompt quotes them" }, "DIFF");
  assert.match(standalone, /Acceptance criteria, from the card body:\nAC1: the parser keeps line numbers\nAC2: the prompt quotes them/);
  assert.match(standalone, /Use request_changes only for one of these/);
  const fenced = reviewerPrompt({ title: "t", body: "Example:\n```\n## Acceptance criteria\n- AC1: x\n```" }, "DIFF");
  assert.doesNotMatch(fenced, /Acceptance criteria, from the card body|Use request_changes only/, "an example in fenced code does not set the bar");
  const nested = reviewerPrompt({ title: "t", body: "Template:\n````md\n```md\n## Acceptance criteria\n```\n- AC1: x\n````" }, "DIFF");
  assert.equal(nested, reviewerPrompt({ title: "t", body: "Template:\n````md\n```md\n## Acceptance criteria\n```\n- AC1: x\n````" }, "DIFF"));
  assert.doesNotMatch(nested, /Use request_changes only/, "nor does one nested in a longer fence");
  assert.match(reviewerPrompt({ title: "t", body: "**Done when** the lane shows the count." }, "DIFF"), /Acceptance criteria, from the card body:\nthe lane shows the count\./);
  assert.match(reviewerPrompt({ title: "t", body: "- [ ] The count updates" }, "DIFF"), /Acceptance criteria, from the card body:\n- \[ \] The count updates/);
});

test("a re-review against criteria states one rule: unresolved valid requests, regressions since, and follow-ups for the rest", () => {
  const previous = { changes: [{ path: "a.ts", comment: "Add the contract test AC2 requires" }], since: "run `git diff aaa bbb`", followUps: [{ title: "Audit enums", body: "Check every enum", key: "follow-up:r1:2" }] };
  const prompt = reviewerPrompt(criteriaCard, "DIFF", { previous });
  // AC4.
  assert.match(prompt, /This is a re-review: the agent reviewer already reviewed an earlier version of this card's work\. It requested these changes\./);
  assert.match(prompt, /\[\{"path":"a\.ts","comment":"Add the contract test AC2 requires"\}\]/);
  assert.match(prompt, /what changed since that review: run `git diff aaa bbb`\./);
  assert.match(prompt, /"changes" may hold only an earlier requested change that was valid and is still not done, whether or not it is a runtime bug \(a test a criterion requires counts\), and a regression, broken persona invariant, failing check or bug introduced by what changed since that review/);
  assert.match(prompt, /A new finding about work that did not change since that review goes in "followUps", never in "changes"/);
  assert.match(prompt, /If an acceptance criterion is not met and the rule allows no change for it, say so in your reason and answer needs_human, not approve/);
  assert.match(prompt, /repeat in "followUps" each that still applies, with its "key" unchanged: \[\{"title":"Audit enums","body":"Check every enum","key":"follow-up:r1:2"\}\]/, "earlier follow-ups are not lost");
  assert.equal(prompt.match(/The re-review rule/g)?.length, 1, "the rule is stated once");
  assert.doesNotMatch(prompt, /concrete problem in the code|unresolved earlier finding that still describes a bug|Record other findings as follow-ups in "reason"/,
    "the send-back rules for cards without criteria are not part of it");

  const afterApproval = reviewerPrompt(criteriaCard, "DIFF", { previous: { changes: [], since: "run `git diff aaa bbb`" } });
  assert.match(afterApproval, /This is a re-review: the agent reviewer already reviewed an earlier version of this card's work\. It requested no changes\. Review what changed since that review: run `git diff aaa bbb`\./,
    "an earlier approval or hand-off still makes it a re-review");
  assert.match(afterApproval, /The re-review rule/);
});

test("without acceptance criteria the reviewer keeps main's bar", () => {
  const first = reviewerPrompt(openCard, "DIFF");
  assert.match(first, /Look for correctness regressions, security issues, missing tests, and changes unrelated to the card\./);
  assert.match(first, /Use request_changes for a concrete problem in the code that the implementing agent can fix without a human decision \(a bug, a failing check, a missing test, an unrelated change to drop\)/);
  assert.doesNotMatch(first, /followUps|Acceptance criteria, from the card body/);
  const again = reviewerPrompt(openCard, "DIFF", { previous: { changes: [{ path: "a.ts", comment: "fix" }], followUps: [{ title: "t", body: "b", key: "follow-up:r:0" }] } });
  assert.match(again, /This is a re-review\. On the previous attempt of this card the agent reviewer sent the work back/);
  assert.match(again, /Use request_changes only for an unresolved earlier finding that still describes a bug, an unmet card requirement, or a violation of a repository invariant/);
  assert.match(again, /Record other findings as follow-ups in "reason"/, "without criteria, follow-ups stay in the reason");
  assert.doesNotMatch(again, /"followUps"|The re-review rule/);
  assert.doesNotMatch(reviewerPrompt(openCard, "DIFF", { previous: { changes: [], since: "x" } }), /re-review/, "an approval is never a re-review without criteria");
});

test("each reviewer suggestion keeps one key: a repeat keeps its own, a new one takes an index the run never handed out", () => {
  const taken = ["follow-up:run:0", "follow-up:run:1", "follow-up:run:3", "follow-up:other:9", "follow-up:run:"];
  const carried = [{ title: "Audit enums", body: "b", key: "follow-up:run:3" }, { title: "From attempt 1", body: "b", key: "follow-up:old:4" }];
  const keyed = keyFollowUps([
    { title: "Something new", body: "b" },
    { title: "Audit enums, reworded", body: "b", key: "follow-up:run:3" },
    { title: "From attempt 1", body: "b", key: "follow-up:old:4" },
    { title: "Claims a key it never had", body: "b", key: "follow-up:run:1" },
    { title: "Repeats a key twice", body: "b", key: "follow-up:run:3" },
  ], "run", carried, taken);
  assert.deepEqual(keyed.items.map(item => item.key), ["follow-up:run:4", "follow-up:run:3", "follow-up:old:4", "follow-up:run:5", "follow-up:run:6"]);
  assert.equal(keyed.issued, 7);
  assert.deepEqual(keyFollowUps([{ title: "t", body: "b" }], "run", [], []).items.map(item => item.key), ["follow-up:run:0"]);
  // A then nothing then C: C never gets A's index, though nobody made A a card.
  const first = keyFollowUps([{ title: "A", body: "b" }], "run", [], ["follow-up:run:0"]);
  const empty = keyFollowUps([], "run", first.items, ["follow-up:run:0"], first.issued);
  assert.deepEqual(keyFollowUps([{ title: "C", body: "b" }], "run", [], ["follow-up:run:0"], empty.issued).items.map(item => item.key), ["follow-up:run:2"]);
});

/** A local board with one reviewed card whose fake reviewer answers with `answer.jsonl` and records each prompt it reads. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "topiary-reviewer-bar-")), repo = join(dir, "repo"), data = join(dir, "data");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  mkdirSync(repo); mkdirSync(join(data, "worktrees"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "original\n"); git(repo, "add", "README.md");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const piBin = join(dir, "fake-pi"), prompts = join(dir, "prompts"), answer = join(dir, "answer.jsonl");
  writeFileSync(piBin, `#!/bin/sh\ncat >> '${prompts}'\nprintf '\\n<<END>>\\n' >> '${prompts}'\ncat '${answer}'\n`); chmodSync(piBin, 0o755);
  const board = new Board(join(dir, "board.sqlite")), repoBoard = board.addRepo(repo);
  board.setAutoReview(repoBoard.id, true);
  // A run is reviewed only when it finishes after auto-review was turned on.
  mock.timers.tick(1000);
  // No send-back hook, so a request_changes verdict is handed to a person, as when a card is out of reruns.
  const auto = new AutoReview(board, new Integration(board, data), piBin);
  const card = board.createCard({ repo, title: criteriaCard.title, body: criteriaCard.body });
  const worktree = join(data, "worktrees", card.id);
  git(repo, "worktree", "add", "-qb", `topiary/${card.id}`, worktree, "HEAD");
  /** Runs one more attempt of the card to Review, with `text` as its change. */
  const attempt = (text: string) => {
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.attach(run.id, process.pid, worktree);
    writeFileSync(join(worktree, "README.md"), `original\n${text}\n`);
    board.recordReport(run.id, "Done.\n\n## Follow-ups\n- Write the changelog entry");
    board.finish(run.id, "review");
    board.recordChangedFiles(run.id, 1);
    return board.getRun(run.id)!;
  };
  const run = attempt("schemas");
  return {
    board, auto, card, run, attempt,
    answer: (value: object | string) => writeFileSync(answer, settle(typeof value === "string" ? value : JSON.stringify(value))),
    prompts: () => readFileSync(prompts, "utf8").split("\n<<END>>\n").filter(Boolean),
    keys: (runId = run.id) => reviewerFollowUps(board.getAutoReviewJob(runId)!.followUps).map(item => `${item.key} ${item.title}`),
    /** Main moved, say: the review no longer counts and the run waits for another. */
    requeue: (runId = run.id) => { mock.timers.tick(1000); assert.equal(board.requeueAutoReview(card.id, runId), true); },
    close: () => { board.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** Runs `body` on a fresh fixture with the clock mocked, and cleans up after. */
async function withFixture(body: (item: ReturnType<typeof fixture>) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T12:00:00.000Z") });
  const item = fixture();
  try { await body(item); }
  finally { item.close(); mock.timers.reset(); }
}

test("requeueing an approved attempt of a card with criteria re-reviews it against the approval, and suggestions keep their keys", () => withFixture(async item => {
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", followUps: [{ title: "Audit enums", body: "Check every enum" }] });
  await item.auto.tick();
  assert.equal(item.board.getAutoReviewJob(item.run.id)!.state, "approved");
  assert.match(item.prompts()[0], /Acceptance criteria, from the card body:/);
  assert.doesNotMatch(item.prompts()[0], /This is a re-review/);
  assert.deepEqual(item.keys(), [`follow-up:${item.run.id}:1 Audit enums`], "slot 0 is the report's follow-up");
  const job = item.board.getAutoReviewJob(item.run.id)!;
  assert.ok(job.reviewedBase && job.reviewedTree, "an approval records the work it saw");

  // A person adds the suggestion to Triage, then main moves and the approval no longer counts.
  item.board.createCard({ repo: item.card.repo, title: "Audit enums", body: "Check every enum", idempotencyKey: `follow-up:${item.run.id}:1`, source: "follow-up" });
  item.requeue();
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", followUps: [
    { title: "Something new", body: "Found on unchanged code" },
    { title: "Audit enums", body: "Check every enum", key: `follow-up:${item.run.id}:1` },
  ] });
  await item.auto.tick();
  const second = item.prompts()[1];
  assert.match(second, /This is a re-review: the agent reviewer already reviewed an earlier version of this card's work\. It requested no changes\./);
  assert.match(second, new RegExp(`what changed since that review: run \`git diff ${job.reviewedTree} ${job.reviewedTree}\``), "it diffs from the tree the approval saw");
  assert.match(second, new RegExp(`"key":"follow-up:${item.run.id}:1"`), "the approval's suggestions go to the re-review with their keys");
  assert.deepEqual(item.keys(), [`follow-up:${item.run.id}:2 Something new`, `follow-up:${item.run.id}:1 Audit enums`]);

  // A re-review that replaces every suggestion gives the new one an index no earlier suggestion had, so it never
  // inherits the decided card's title or decision.
  item.requeue();
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", followUps: [{ title: "Replacement", body: "b" }] });
  await item.auto.tick();
  assert.deepEqual(item.keys(), [`follow-up:${item.run.id}:3 Replacement`]);
}));

test("a suggestion never reuses the key of one an empty or failed review dropped, though nobody made it a card", () => withFixture(async item => {
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", followUps: [{ title: "A", body: "b" }] });
  await item.auto.tick();
  assert.deepEqual(item.keys(), [`follow-up:${item.run.id}:1 A`]);
  item.requeue();
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met" });
  await item.auto.tick();
  assert.deepEqual(item.keys(), [], "an empty verdict replaces the list");
  item.requeue();
  item.answer("not a verdict");
  await item.auto.tick();
  item.requeue();
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met", followUps: [{ title: "C", body: "b" }] });
  await item.auto.tick();
  assert.deepEqual(item.keys(), [`follow-up:${item.run.id}:2 C`], "index 1 stays A's");
}));

test("a request_changes hand-off is re-reviewed against its requests and snapshot, without counting as a send-back", () => withFixture(async item => {
  const asked = [{ path: "README.md", comment: "Add the contract test AC2 requires" }];
  item.answer({ verdict: "request_changes", reason: "AC2 not met", changes: asked, followUps: [{ title: "Audit enums", body: "b" }] });
  await item.auto.tick();
  const job = item.board.getAutoReviewJob(item.run.id)!;
  assert.equal(job.state, "needs_human");
  assert.equal(job.changes, "", "a hand-off is not a send-back");
  assert.equal(item.board.reviewerSendBacks(item.card.id), 0, "runs/I2: only send-backs count toward the limit");
  assert.deepEqual(JSON.parse(job.requests), asked);
  item.requeue();
  item.answer({ verdict: "approve", reason: "Earlier changes: 1 done. AC1 met; AC2 met" });
  await item.auto.tick();
  const second = item.prompts()[1];
  assert.match(second, /It requested these changes\./);
  assert.match(second, /\[\{"path":"README\.md","comment":"Add the contract test AC2 requires"\}\]/);
  assert.match(second, new RegExp(`git diff ${job.reviewedTree} `));
  assert.match(second, new RegExp(`"key":"follow-up:${item.run.id}:1"`));
}));

test("a failed re-review leaves the last verdict for the next one", () => withFixture(async item => {
  const asked = [{ path: "README.md", comment: "Add the contract test AC2 requires" }];
  item.answer({ verdict: "request_changes", reason: "AC2 not met", changes: asked, followUps: [{ title: "Audit enums", body: "b" }] });
  await item.auto.tick();
  const verdict = item.board.getAutoReviewJob(item.run.id)!;
  item.requeue();
  item.answer("not a verdict");
  await item.auto.tick();
  const failed = item.board.getAutoReviewJob(item.run.id)!;
  assert.match(failed.handoff, /stopped before a verdict/);
  assert.deepEqual([failed.reviewedBase, failed.reviewedTree, failed.requests, failed.followUps], [verdict.reviewedBase, verdict.reviewedTree, verdict.requests, verdict.followUps]);
  assert.deepEqual(item.keys(), [`follow-up:${item.run.id}:1 Audit enums`], "its follow-ups still show");
  item.requeue();
  item.answer({ verdict: "approve", reason: "AC1 met; AC2 met" });
  await item.auto.tick();
  const third = item.prompts()[2];
  assert.match(third, /It requested these changes\.[^\n]*\n\[\{"path":"README\.md"/);
  assert.match(third, new RegExp(`git diff ${verdict.reviewedTree} `));
}));

test("a hand-off kept for a later attempt carries its verdict to that attempt's next review", () => withFixture(async item => {
  const asked = [{ path: "README.md", comment: "Add the contract test AC2 requires" }];
  item.answer({ verdict: "request_changes", reason: "AC2 not met", changes: asked, followUps: [{ title: "Audit enums", body: "b" }] });
  await item.auto.tick();
  const first = item.board.getAutoReviewJob(item.run.id)!;
  mock.timers.tick(1000);
  const second = item.attempt("schemas and the contract test");
  assert.equal(item.board.keepAutoReview(item.card.id, second.id, item.run.id, "fingerprint"), true);
  const copied = item.board.getAutoReviewJob(second.id)!;
  assert.deepEqual([copied.reviewedBase, copied.reviewedTree, copied.requests, copied.followUps], [first.reviewedBase, first.reviewedTree, first.requests, first.followUps]);
  item.requeue(second.id);
  item.answer({ verdict: "approve", reason: "Earlier changes: 1 done. AC1 met; AC2 met", followUps: [{ title: "Audit enums", body: "b", key: `follow-up:${item.run.id}:1` }] });
  await item.auto.tick();
  const prompt = item.prompts()[1];
  assert.match(prompt, /It requested these changes\.[^\n]*\n\[\{"path":"README\.md"/);
  assert.match(prompt, new RegExp(`git diff ${first.reviewedTree} `), "it diffs from the work the kept hand-off judged");
  assert.deepEqual(item.keys(second.id), [`follow-up:${item.run.id}:1 Audit enums`], "a carried suggestion keeps the key it had on attempt 1");
}));

test("the reviewer's follow-ups are kept on its job, after the report's in the card's list, until another verdict replaces them", () => {
  const dir = mkdtempSync(join(tmpdir(), "topiary-reviewer-bar-"));
  // A run is a candidate only when it finishes after auto-review was turned on, so the clock moves on in between.
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T12:00:00.000Z") });
  const board = new Board(join(dir, "board.sqlite"));
  try {
    const repoBoard = board.addRepo(join(dir, "repo"));
    board.setAutoReview(repoBoard.id, true);
    mock.timers.tick(1000);
    const card = board.createCard({ repo: repoBoard.repo, title: criteriaCard.title, body: criteriaCard.body });
    board.setStatus(card.id, "ready");
    const run = board.claim(card.id);
    board.finish(run.id, "review");
    board.beginAutoReview(card.id, run.id);
    const suggestion = { title: "Audit enums", body: "Check every enum", key: `follow-up:${run.id}:1` };
    board.finishAutoReview(run.id, "approved", "AC1 met; AC2 met", "", undefined, "", { verdict: { reviewed: { base: "b", tree: "t" }, followUps: [suggestion], followUpsIssued: 2 } });
    const job = board.getAutoReviewJob(run.id)!;
    assert.deepEqual(reviewerFollowUps(job.followUps), [suggestion]);
    assert.equal(job.followUpsIssued, 2);
    const report = "Done.\n\n## Follow-ups\n- Write the changelog entry";
    assert.deepEqual([...followUps(report), ...reviewerFollowUps(job.followUps)].map(item => item.title), ["Write the changelog entry", "Audit enums"]);
    assert.deepEqual(reviewerFollowUps("not json"), [], "an unreadable list shows none");
    assert.deepEqual(reviewerFollowUps(JSON.stringify([{ title: "t", body: "b" }])), [], "a suggestion with no key is never shown under a guessed one");
    board.requeueAutoReview(card.id, run.id);
    board.beginAutoReview(card.id, run.id);
    assert.deepEqual(reviewerFollowUps(board.getAutoReviewJob(run.id)!.followUps), [suggestion], "a review in progress leaves the last verdict's");
    board.finishAutoReview(run.id, "approved", "AC1 met; AC2 met", "", undefined, "", { verdict: { reviewed: { base: "b", tree: "t2" }, followUpsIssued: 1 } });
    assert.equal(board.getAutoReviewJob(run.id)!.followUps, "", "a verdict with none replaces them");
    assert.equal(board.getAutoReviewJob(run.id)!.followUpsIssued, 2, "the count of issued indexes never goes down");
  } finally {
    board.close();
    mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});
