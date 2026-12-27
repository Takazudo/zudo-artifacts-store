// Read-only decision aid. GitHub and the release CLI remain authoritative.
import { readFileSync } from "node:fs";
export function decision(round, current) {
  if (
    round.target !== "main" ||
    current.target !== "main" ||
    round.kind !== "release"
  )
    return "development";
  if (
    !round.base ||
    !round.head ||
    !round.develop ||
    round.head !== current.head ||
    round.base !== current.base ||
    round.develop !== current.included
  )
    return "refresh";
  if (
    !["verify", "engines-floor", "validate", ...(current.required ?? [])].every(
      (name) => current.checks?.[name] === "success",
    )
  )
    return "hold";
  if (!current.approved) return "hold";
  if (!current.accepted) return "merge";
  if (current.accepted !== current.main || current.push !== "success")
    return "hold";
  if (
    !Array.isArray(current.targets) ||
    current.targets.some(
      (t) => !["verified", "skip", "ready"].includes(t.state),
    )
  )
    return "hold";
  return current.targets.find((t) => t.state === "ready")?.name ?? "sync";
}
if (import.meta.main) {
  const [round, current] = process.argv
    .slice(2)
    .map((file) => JSON.parse(readFileSync(file, "utf8")));
  console.log(decision(round, current));
}
