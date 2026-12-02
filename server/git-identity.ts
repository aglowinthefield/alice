import { execFileSync } from "./blocking.js";

/**
 * Config arguments to put before a `commit` or `merge` that Topiary makes on the operator's behalf. Topiary commits as
 * the operator: their `user.name`, `user.email` and signing settings (`commit.gpgsign`, `user.signingkey`) apply, so
 * a signed commit's author matches the key and the forge shows it as verified. Only when the repository has no
 * name or email configured does Topiary fill in its own, so the commit still succeeds.
 */
export function commitIdentityArgs(repo: string): string[] {
  const configured = (key: string) => {
    try { return execFileSync("git-identity.commitIdentityArgs.config", "git", ["-C", repo, "config", "--get", key], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
    catch { return ""; }
  };
  const args: string[] = [];
  if (!configured("user.name")) args.push("-c", "user.name=Topiary");
  if (!configured("user.email")) args.push("-c", "user.email=topiary@localhost");
  return args;
}
