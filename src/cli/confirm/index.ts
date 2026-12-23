// `facebook-mcp confirm <plan_id>` (SEC-02, task C09): show the operator the
// write that is waiting for approval and print its one-time code.
//
// Offline: it reads the pending confirmation the server saved and the operator's
// own FB_CONFIRM_TOKEN. The bootstrap owns argv, the terminal check and the
// streams; this module only turns them into a text and an exit code.

import { defaultConfirmDir } from '../../core/config.js';
import type { Settings } from '../../core/index.js';
import {
  confirmationCode,
  isSafePlanId,
  readPending,
  removePending,
  type PendingReadFailure,
} from '../../mcp/confirm-code.js';
import { evidenceLines } from '../../mcp/evidence.js';
import { subcommandHint } from '../../mcp/launch-command.js';

/** Injected inputs for {@link runConfirm}. */
export interface ConfirmCommandInput {
  /** The arguments after `confirm`. */
  readonly args: readonly string[];
  readonly settings: Pick<Settings, 'confirmToken' | 'confirmDir'>;
  /** Epoch ms. */
  readonly now: number;
  /** Whether a person is at a terminal: stdin and stderr are both TTYs. */
  readonly interactive: boolean;
  readonly launchCommand: string;
}

export interface ConfirmCommandResult {
  readonly text: string;
  /** 0 when a code was printed, 2 otherwise. */
  readonly exitCode: 0 | 2;
}

const READ_FAILURES: Readonly<Record<PendingReadFailure, string>> = {
  missing:
    'No write with this plan_id is waiting for a code. It may have expired or been used, ' +
    'the agent may not have tried to apply it yet, or the server may not run with ' +
    'FB_CONFIRM_TOKEN_MODE=code. If the server gets its own XDG_STATE_HOME, set the same one here.',
  'unsafe-file':
    'The pending confirmation file is not a private file of yours, so it was not read. ' +
    'Do not approve this write.',
  'not-authentic':
    'The pending confirmation does not verify with this FB_CONFIRM_TOKEN. Either the server ' +
    'uses a different value, or the file was changed after the server wrote it. ' +
    'Do not approve this write until you know which.',
  'other-version':
    'The pending confirmation was written by another version of facebook-mcp, so it cannot be ' +
    'shown in full here. Run this command with the version the server runs, or restart the ' +
    'server and preview the write again.',
};

/** Describe one pending write and derive its code. Never throws, never logs. */
export async function runConfirm(
  input: ConfirmCommandInput,
): Promise<ConfirmCommandResult> {
  const { args, settings, now } = input;
  const [planId] = args;
  // The argument is not echoed: a pasted token lands here as easily as an id.
  if (args.length !== 1 || planId === undefined || !isSafePlanId(planId)) {
    return refuse(`Usage: ${subcommandHint(input.launchCommand, 'confirm')} <plan_id>`);
  }
  // A code is for a person. This stops an agent's piped shell from collecting
  // one in passing; it is not a boundary against a process that fakes a terminal.
  if (!input.interactive) {
    return refuse(
      'Run this command yourself in a terminal; it prints no code to a pipe.',
    );
  }
  const secret = settings.confirmToken;
  if (secret === undefined || secret === '') {
    return refuse(
      'FB_CONFIRM_TOKEN is not set here (or is too short). Set the same value the server uses.',
    );
  }
  const dir = settings.confirmDir ?? defaultConfirmDir();
  const record = await readPending(dir, secret, planId);
  if (typeof record === 'string') return refuse(READ_FAILURES[record]);
  if (record.expiresAt <= now) {
    await removePending(dir, planId);
    return refuse('This plan has expired. Ask the agent to preview the write again.');
  }

  const evidence = evidenceLines(record.evidence);
  const secondsLeft = Math.ceil((record.expiresAt - now) / 1000);
  return {
    exitCode: 0,
    text: [
      'A write is waiting for your approval:',
      '',
      `  Action:   ${printable(record.summary)}`,
      `  Tool:     ${printable(record.tool)} (${printable(record.tier)})`,
      `  Page:     ${record.pageId === null ? 'not tied to one Page' : printable(record.pageId)}`,
      `  Plan:     ${record.planId}`,
      `  Expires:  in ${String(secondsLeft)} s`,
      ...(evidence.length > 0 ? ['', ...evidence] : []),
      '',
      'If this is what you want, give the agent this code. It works once, for this write only:',
      '',
      `  ${confirmationCode(secret, record)}`,
      '',
      'If not, close this window; nothing happens without the code.',
    ].join('\n'),
  };
}

function refuse(text: string): ConfirmCommandResult {
  return { text, exitCode: 2 };
}

/**
 * One line, with control and invisible characters spelled out. The summary can
 * quote text a stranger wrote, and a raw escape sequence or line break could
 * redraw what the operator is approving.
 */
function printable(text: string): string {
  return text
    .replace(/[ \t\r\n]+/g, ' ')
    .replace(
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
      (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
    );
}
