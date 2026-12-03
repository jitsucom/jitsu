export type WorkspaceRef = { id?: string; slug?: string };

export type WorkspaceChoice<W extends WorkspaceRef> =
  | { kind: "found"; workspace: W }
  | { kind: "none" }
  | { kind: "ask"; workspaces: W[]; warning?: string }
  | { kind: "refuse"; message: string };

/**
 * Which workspace `deploy` goes to. Precedence: the -w/--workspace flag, then the project config (jitsu.json or the package.json
 * "jitsu" key), then the default workspace of ~/.jitsu/jitsu-cli.json, then the list. A reference may be an id or a slug.
 */
export function chooseWorkspace<W extends WorkspaceRef>(args: {
  explicit?: string;
  /** a function, not a value: reading it can fail (a malformed ~/.jitsu/jitsu-cli.json), so it runs only when `explicit` is absent */
  configured?: () => string | undefined;
  workspaces: W[];
  interactive: boolean;
}): WorkspaceChoice<W> {
  const { explicit, workspaces } = args;
  const find = (ref?: string) => (ref ? workspaces.find(w => w.id === ref || w.slug === ref) : undefined);
  if (explicit) {
    const workspace = find(explicit);
    return workspace
      ? { kind: "found", workspace }
      : { kind: "refuse", message: `Workspace '${explicit}' not found (or you don't have access)` };
  }
  const configured = args.configured?.();
  const workspace = find(configured);
  if (workspace) return { kind: "found", workspace };
  if (workspaces.length === 0) return { kind: "none" };
  if (configured) {
    // A workspace was named and is not in the list: a key limited to another workspace, a stale default, the wrong account. Never
    // turn that into the workspace that happens to be listed (a key limited to production would deploy a staging project to
    // production): a person picks one, and a run without a person stops.
    return args.interactive
      ? {
          kind: "ask",
          workspaces,
          warning: `Configured workspace ${configured} not found or not accessible. Selecting manually.`,
        }
      : {
          kind: "refuse",
          message: `Configured workspace ${configured} not found or not accessible with this key (it can reach: ${workspaces
            .map(w => w.slug || w.id)
            .join(", ")}). Pass -w <workspace> to choose where to deploy.`,
        };
  }
  if (workspaces.length === 1) return { kind: "found", workspace: workspaces[0] };
  return { kind: "ask", workspaces };
}
