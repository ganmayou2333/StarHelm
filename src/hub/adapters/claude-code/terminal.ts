import { spawn, type ChildProcess } from 'node:child_process';
import { ErrorCode, fail } from '../../../errors.js';
import { redact } from './redact.js';

/**
 * The terminal of one session (M1-3).
 *
 * The harness asks the host to run a command: it does not get a shell of its
 * own. Two rules hold here.
 *
 * The terminal is off unless a host turns it on. A plain session does not
 * run commands, and the permission model of the hub asks for commands to be
 * cut off from the network by default, which this card does not implement.
 * A host that wants the terminal says so and approves every command
 * itself; a command that is not approved never starts.
 *
 * The output is masked before it leaves: a command that prints its own
 * environment must not carry a key into the event stream.
 */

/** How much output of one terminal is kept. */
export const TERMINAL_OUTPUT_LIMIT = 64 * 1024;

/** The variables a command of the session may see. */
const TERMINAL_ENV_ALLOW_LIST = [
  'PATH',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'HOME',
  'USERPROFILE',
];

/** One command the harness wants to run. */
export interface TerminalCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface TerminalServiceOptions {
  /** The working directory of the session; commands may not leave it. */
  readonly cwd: string;
  /**
   * Approves one command.
   *
   * The service does not decide: the host that owns the session decides,
   * and a command that is not approved never starts.
   */
  readonly policy: (command: TerminalCommand) => Promise<boolean>;
  /** The variables the commands may see, on top of the built-in list. */
  readonly env?: Readonly<Record<string, string>>;
}

interface TerminalEntry {
  readonly id: string;
  readonly child: ChildProcess;
  output: string;
  truncated: boolean;
  exitCode: number | null;
  signal: string | null;
  exited: boolean;
  readonly waiters: Array<(entry: TerminalEntry) => void>;
}

/** One running command of the session. */
export class TerminalService {
  private readonly options: TerminalServiceOptions;
  private readonly terminals = new Map<string, TerminalEntry>();
  private nextId = 1;

  constructor(options: TerminalServiceOptions) {
    this.options = options;
  }

  /** Answers the ACP terminal methods of the agent. */
  async handle(method: string, params: unknown): Promise<unknown> {
    const request = (params ?? {}) as {
      command?: string;
      args?: string[];
      cwd?: string;
      terminalId?: string;
    };
    if (method === 'terminal/create') {
      return this.create(request);
    }
    if (method === 'terminal/output') {
      const entry = this.require(request.terminalId);
      return {
        output: entry.output,
        truncated: entry.truncated,
        exitStatus: entry.exited
          ? { exitCode: entry.exitCode, signal: entry.signal }
          : null,
      };
    }
    if (method === 'terminal/wait_for_exit') {
      const entry = this.require(request.terminalId);
      await this.waitForExit(entry);
      return { exitCode: entry.exitCode, signal: entry.signal };
    }
    if (method === 'terminal/kill') {
      const entry = this.require(request.terminalId);
      entry.child.kill();
      return {};
    }
    if (method === 'terminal/release') {
      const entry = this.require(request.terminalId);
      this.terminals.delete(entry.id);
      return {};
    }
    fail(ErrorCode.InvalidInput, 'unknown terminal method: ' + method, { method });
  }

  /** Stops every command of the session. */
  close(): void {
    for (const entry of this.terminals.values()) {
      try {
        entry.child.kill();
      } catch {
        // A command that is already gone needs nothing.
      }
    }
    this.terminals.clear();
  }

  private async create(request: { command?: string; args?: string[]; cwd?: string }): Promise<{ terminalId: string }> {
    const command = request.command ?? '';
    if (command === '') {
      fail(ErrorCode.InvalidInput, 'the terminal request has no command', {});
    }
    const args = Array.isArray(request.args) ? request.args.map((entry) => String(entry)) : [];
    const approved = await this.options.policy({ command, args });
    if (!approved) {
      fail(ErrorCode.InvalidInput, 'the command was not approved: ' + command, {
        command,
        args,
      });
    }
    const child = spawn(command, args, {
      cwd: this.options.cwd,
      env: this.buildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const id = 'term-' + this.nextId++;
    const entry: TerminalEntry = {
      id,
      child,
      output: '',
      truncated: false,
      exitCode: null,
      signal: null,
      exited: false,
      waiters: [],
    };
    const append = (chunk: Buffer | string): void => {
      const text = redact(chunk.toString());
      const room = TERMINAL_OUTPUT_LIMIT - entry.output.length;
      if (room <= 0) {
        entry.truncated = true;
        return;
      }
      if (text.length > room) {
        entry.output += text.slice(0, room);
        entry.truncated = true;
        return;
      }
      entry.output += text;
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('exit', (code, signal) => {
      entry.exitCode = code;
      entry.signal = signal;
      entry.exited = true;
      for (const waiter of entry.waiters.splice(0)) waiter(entry);
    });
    child.on('error', (error) => {
      append('the command could not be started: ' + String(error) + '\n');
      entry.exitCode = null;
      entry.signal = null;
      entry.exited = true;
      for (const waiter of entry.waiters.splice(0)) waiter(entry);
    });
    this.terminals.set(id, entry);
    return { terminalId: id };
  }

  private require(terminalId: string | undefined): TerminalEntry {
    const entry = terminalId ? this.terminals.get(terminalId) : undefined;
    if (!entry) {
      fail(ErrorCode.InvalidInput, 'the terminal request names an unknown terminal', {
        terminalId: terminalId ?? null,
      });
    }
    return entry;
  }

  private waitForExit(entry: TerminalEntry): Promise<void> {
    if (entry.exited) return Promise.resolve();
    return new Promise((resolve) => {
      entry.waiters.push(() => resolve());
    });
  }

  private buildEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of TERMINAL_ENV_ALLOW_LIST) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    for (const [name, value] of Object.entries(this.options.env ?? {})) env[name] = value;
    return env;
  }
}
