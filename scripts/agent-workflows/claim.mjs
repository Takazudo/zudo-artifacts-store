// One create-only operation shared by all release destinations. Never update
// or retry on collision, timeout, missing access or an ambiguous response.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { repo } from "../release/lib.mjs";
const ref = "refs/heads/release/round";
function create({ ref, sha }) {
  return JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        "--hostname",
        "github.com",
        "-X",
        "POST",
        "repos/" + repo + "/git/refs",
        "-f",
        "ref=" + ref,
        "-f",
        "sha=" + sha,
      ],
      { encoding: "utf8", stdio: "pipe" },
    ),
  );
}
export function claim(sha, createOnly = create) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  try {
    const result = createOnly({ ref, sha });
    if (result.ref === ref && result.object.sha === sha) return "claimed";
  } catch {
    // Do not confuse an ambiguous write with authority to continue.
  }
  return "hold";
}
if (import.meta.main) {
  assert.equal(process.argv[2], "--claim");
  const result = claim(process.argv[3]);
  console.log(result);
  if (result !== "claimed") process.exitCode = 1;
}
