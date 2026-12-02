import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "../server/worker.js";
import { fixture, waitFor } from "./github-pr-fixture.js";

test("a work prompt too long for a command line reaches Pi whole as an @file, and a short one stays inline", { skip: process.platform === "win32" && "the fake Pi is a shell script" }, async () => {
  const f = fixture(undefined, "default");
  try {
    // The fake Pi keeps the prompt argument, and the file's text when it is an @file, then finishes like a real run.
    const captured = join(f.dir, "prompt-arg"), contents = join(f.dir, "prompt-file");
    writeFileSync(f.fakePi, `#!/bin/sh\nfor last; do :; done\nprintf '%s' "$last" > "${captured}"\ncase "$last" in @*) cat "\${last#@}" > "${contents}";; esac\necho done > feature.txt\nprintf '%s\\n' '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Done"}}' '{"type":"agent_settled","aborted":false}'\n`);
    chmodSync(f.fakePi, 0o755);
    const run = async (body: string) => {
      const card = f.board.createCard({ title: "Prompt size", body, repo: f.repo });
      f.board.setStatus(card.id, "ready");
      const started = new Worker(f.board, f.data, f.fakePi).start(f.board.getCard(card.id)!);
      await waitFor(() => f.board.getRun(started.id)?.status !== "running");
      assert.equal(f.board.getRun(started.id)?.status, "review", f.board.getRun(started.id)?.error ?? "");
    };

    await run("Short body.");
    assert.match(readFileSync(captured, "utf8"), /^Task from Topiary card [\w-]+: Prompt size\n\nShort body\./);

    const body = `${"Requirement line.\n".repeat(1500)}AC9: the last criterion`;
    await run(body);
    assert.match(readFileSync(captured, "utf8"), /^@.*\.prompt\.md$/);
    assert.ok(readFileSync(contents, "utf8").includes(`${body}`), "the file holds the whole prompt");
    assert.ok(!existsSync(readFileSync(captured, "utf8").slice(1)), "the file is removed once the run ends");
  } finally { f.cleanup(); }
});
