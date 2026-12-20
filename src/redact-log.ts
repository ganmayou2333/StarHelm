import { createWriteStream, type WriteStream } from 'node:fs';

export type RedactText = (text: string) => string;
export type RedactedLogChannel = 'head' | 'stdout' | 'stderr' | 'tail';

const CHANNEL_ORDER: readonly RedactedLogChannel[] = ['head', 'stdout', 'stderr', 'tail'];

/**
 * Buffers each stream separately and writes only redacted bytes at end().
 *
 * Redaction must never run per raw chunk: a secret value or a multi-byte UTF-8
 * character can be split across stream chunks. stdout and stderr are also
 * buffered separately, so an interleaved chunk from the other stream can never
 * cut a value that one stream printed whole. The file is created immediately so
 * the log path stays bound to the run, but nothing reaches it before end().
 */
export class RedactedLogSink {
  private readonly log: WriteStream;
  private readonly buckets: Record<RedactedLogChannel, string[]> = {
    head: [],
    stdout: [],
    stderr: [],
    tail: [],
  };
  private readonly redact: RedactText;
  private accepting = true;
  private ended: Promise<void> | null = null;

  constructor(logPath: string, redact: RedactText) {
    this.log = createWriteStream(logPath, { flags: 'w' });
    this.redact = redact;
  }

  write(channel: RedactedLogChannel, text: string): void {
    if (!this.accepting || text.length === 0) return;
    this.buckets[channel].push(text);
  }

  end(): Promise<void> {
    if (this.ended) return this.ended;
    this.accepting = false;
    const safe = CHANNEL_ORDER.map((channel) => this.redact(this.buckets[channel].join(''))).join('');
    for (const channel of CHANNEL_ORDER) this.buckets[channel].length = 0;
    this.ended = new Promise<void>((resolve, reject) => {
      this.log.once('error', reject);
      this.log.end(safe, () => resolve());
    });
    return this.ended;
  }
}
