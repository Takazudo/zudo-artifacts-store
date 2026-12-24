import { ArtifactsStoreError } from "../errors.js";
import { invalid } from "../files.js";
import type { PushBudget } from "../limits.js";
import { pathCollisionKey } from "../paths.js";
import type { RemoteTreeEntry } from "../repository-binding.js";
import type { FileMode, GitObjectId } from "../snapshot.js";
import type { EncodedGitObject } from "../transport.js";
import { EMPTY_TREE_ID, encodeTree, type GitTreeEntry } from "./objects.js";

export interface AppliedChanges {
  root: GitObjectId;
  /** The rebuilt directories, children before parents. */
  trees: EncodedGitObject[];
}

interface Leaf { mode: string; id: GitObjectId }

interface Directory {
  /** The stored tree, or null for a directory that did not exist. */
  id: GitObjectId | null;
  /** Null until read. */
  children: Map<string, Leaf | Directory> | null;
  dirty: boolean;
}

const isDirectory = (node: Leaf | Directory): node is Directory => "children" in node;

/**
 * Applies file changes to a stored tree and reads only the directories on
 * the changed paths. Everything else is carried over by object id.
 */
export class TreeEditor {
  private readonly root: Directory;

  constructor(
    root: GitObjectId | null,
    private readonly readTree: (id: GitObjectId) => Promise<RemoteTreeEntry[]>,
    private readonly budget: PushBudget,
  ) {
    this.root = { id: root === EMPTY_TREE_ID ? null : root, children: null, dirty: false };
  }

  private async load(directory: Directory): Promise<Map<string, Leaf | Directory>> {
    if (directory.children) return directory.children;
    const children = new Map<string, Leaf | Directory>();
    for (const entry of directory.id === null ? [] : await this.readTree(directory.id)) {
      children.set(entry.name, entry.type === "tree" ? { id: entry.id, children: null, dirty: false } : { mode: entry.mode, id: entry.id });
    }
    return directory.children = children;
  }

  /** The blob at a path, `null` when nothing is there, or `"directory"`. */
  async blobAt(path: string): Promise<GitObjectId | null | "directory"> {
    let node: Leaf | Directory | undefined = this.root;
    for (const name of path.split("/")) {
      if (!isDirectory(node)) return null;
      node = (await this.load(node)).get(name);
      if (!node) return null;
    }
    return isDirectory(node) ? "directory" : node.id;
  }

  /** Deletes a file; a path without a file already has the wanted state. Emptied directories disappear. */
  async delete(path: string): Promise<void> {
    await this.remove(this.root, path.split("/"), path);
  }

  private async remove(directory: Directory, names: string[], path: string): Promise<void> {
    const [name, ...rest] = names as [string, ...string[]];
    const children = await this.load(directory);
    const child = children.get(name);
    if (!child) return;
    if (rest.length === 0) {
      if (isDirectory(child)) invalid(`change-path-is-directory:${path}`);
      children.delete(name);
      directory.dirty = true;
    } else if (isDirectory(child)) {
      await this.remove(child, rest, path);
      if (child.dirty) directory.dirty = true;
      if (child.children?.size === 0) children.delete(name);
    }
  }

  async write(path: string, mode: FileMode, id: GitObjectId): Promise<void> {
    const names = path.split("/");
    let directory = this.root;
    for (const [index, name] of names.entries()) {
      const children = await this.load(directory);
      const existing = children.get(name);
      const last = index === names.length - 1;
      if (existing ? isDirectory(existing) === last : this.hasAlias(children, name)) invalid(`path-collision:${path}`);
      directory.dirty = true;
      if (last) children.set(name, { mode, id });
      else if (existing) directory = existing as Directory;
      else {
        const created: Directory = { id: null, children: new Map(), dirty: true };
        children.set(name, created);
        directory = created;
      }
    }
  }

  private hasAlias(children: Map<string, unknown>, name: string): boolean {
    const key = pathCollisionKey(name);
    for (const sibling of children.keys()) if (pathCollisionKey(sibling) === key) return true;
    return false;
  }

  build(): AppliedChanges {
    const trees = new Map<GitObjectId, EncodedGitObject>();
    const encode = (directory: Directory, path: string): GitObjectId => {
      if (!directory.dirty && directory.id !== null) return directory.id;
      const entries: GitTreeEntry[] = [];
      for (const [name, child] of directory.children ?? []) {
        if (isDirectory(child)) entries.push({ name, mode: "40000", id: encode(child, path === "" ? name : `${path}/${name}`) });
        else if (child.mode === "100644" || child.mode === "100755") entries.push({ name, mode: child.mode, id: child.id });
        // This package never writes symlinks or submodules, so another writer did.
        else throw new ArtifactsStoreError("integrity", `unsupported-tree-entry:${path === "" ? name : `${path}/${name}`}`);
      }
      if (entries.length > this.budget.maxEntriesPerFolder) invalid(`folder-too-large:${path}`);
      const tree = encodeTree(entries);
      trees.set(tree.id, tree);
      return tree.id;
    };
    const root = encode(this.root, "");
    return { root, trees: [...trees.values()] };
  }
}
