import { spawnSync } from "node:child_process";
import { inventory, resolve } from "./resolve-bumps.mjs";

export function audit({ dir, manager }) {
  return spawnSync(manager, ["audit", "--json"], {
    cwd: dir,
    encoding: "utf8",
    maxBuffer: 32 << 20,
  });
}
export function reports(roots, execute = audit) {
  return roots.map((root) => {
    const { status, stdout } = execute(root);
    const report = JSON.parse(stdout);
    if (
      ![0, 1].includes(status) ||
      report.error ||
      !report.metadata?.vulnerabilities ||
      !(report.advisories || report.vulnerabilities)
    )
      throw Error("Incomplete audit at " + root.dir);
    return { ...root, report };
  });
}
export async function composite(args, root = ".", execute = audit, lookup) {
  if (
    args.some((a) => a.startsWith("-") && !["--dry-run", "--json"].includes(a))
  )
    throw Error("Planning only");
  const inv = inventory(root);
  const before = reports(inv.roots, execute);
  const plan = await resolve(
    inv,
    args.filter((a) => !a.startsWith("-")),
    lookup,
  );
  return { before, plan };
}
if (import.meta.main)
  console.log(JSON.stringify(await composite(process.argv.slice(2)), null, 2));
