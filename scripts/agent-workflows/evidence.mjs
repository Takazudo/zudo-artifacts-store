// Read-only decision aid. GitHub and the release CLI remain authoritative.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

export function decision(round, current) {
  if (
    round.target !== "main" ||
    current.target !== "main" ||
    round.kind !== "release"
  )
    return "development";
  const { base, head, develop, destinations } = round;
  const { checks, approval } = current;
  if (
    !base ||
    !head ||
    !develop ||
    develop !== current.included ||
    ![current, checks, approval].every(
      (snapshot) => snapshot?.head === head && snapshot?.base === base,
    )
  )
    return "refresh";
  if (
    !Array.isArray(destinations) ||
    !destinations.length ||
    destinations.some((name) => typeof name !== "string" || !name.trim()) ||
    new Set(destinations).size !== destinations.length ||
    !isDeepStrictEqual(approval.destinations, destinations) ||
    approval.approved !== true
  )
    return "hold";
  if (
    !["verify", "engines-floor", "validate", ...(current.required ?? [])].every(
      (name) => checks.results?.[name] === "success",
    )
  )
    return "hold";
  if (!current.accepted) return "merge";
  if (current.accepted !== current.main || current.push !== "success")
    return "hold";
  const { targets } = current;
  if (
    !Array.isArray(targets) ||
    targets.length !== destinations.length ||
    destinations.some(
      (name, index) =>
        targets[index]?.name !== name ||
        !["verified", "skipped", "ready"].includes(targets[index].state),
    )
  )
    return "hold";
  return targets.find((t) => t.state === "ready")?.name ?? "sync";
}
if (import.meta.main) {
  const [round, current] = process.argv
    .slice(2)
    .map((file) => JSON.parse(readFileSync(file, "utf8")));
  console.log(decision(round, current));
}
