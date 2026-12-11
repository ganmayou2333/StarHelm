/**
 * The form that points a session at another workspace (M1-5).
 *
 * The module is free of react and of the browser on purpose: what the form
 * shows and what it sends is the part of the ui that can be checked
 * without a browser, and the tests of the hub run it in node.
 *
 * The rule of the module is one: the form takes the values of the session
 * when it is opened, not when the page was drawn. A page that is drawn
 * before the data of the session is there would keep the empty values it
 * was given, and a switch in the directory mode would send an empty path
 * - which the hub refuses with a 400.
 */

/** The mode of a workspace. */
export type WorkspaceMode = 'worktree' | 'directory';

/** The workspace of a session, as far as the form needs it. */
export interface WorkspaceFormSource {
  readonly mode: string | null;
  readonly path: string | null;
  readonly repoPath: string | null;
}

/** The values the form starts with. */
export interface WorkspaceFormValues {
  /** The mode the form starts in. */
  readonly mode: WorkspaceMode;
  /** The repository of the work tree mode. */
  readonly repoPath: string;
  /** The directory of the directory mode. */
  readonly directoryPath: string;
}

/**
 * The values the form starts with.
 *
 * A session whose workspace is a directory starts in the directory mode
 * and carries its path over; a session with a work tree starts in the
 * work tree mode and carries its repository over. A session without a
 * workspace starts with the work tree mode and an empty path: there is
 * nothing to carry over from a workspace that is not there.
 */
export function workspaceFormValues(
  workspace: WorkspaceFormSource | null | undefined,
): WorkspaceFormValues {
  const mode: WorkspaceMode = workspace?.mode === 'directory' ? 'directory' : 'worktree';
  return {
    mode,
    repoPath: workspace?.repoPath ?? '',
    directoryPath: mode === 'directory' ? (workspace?.path ?? '') : '',
  };
}

/**
 * The path the form sends in the mode it is in.
 */
export function workspaceFormPath(values: WorkspaceFormValues): string {
  return values.mode === 'worktree' ? values.repoPath : values.directoryPath;
}

/**
 * True when the form can be sent.
 *
 * The hub needs a path in both modes. An empty path is refused with a
 * 400, so the person in front of the screen is told about it before the
 * request is sent.
 */
export function canSwitchWorkspace(mode: WorkspaceMode, path: string): boolean {
  return path.trim() !== '';
}
