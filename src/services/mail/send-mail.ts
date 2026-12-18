import axios, { type AxiosInstance } from 'axios';

/**
 * Mail notification options.
 */
export interface MailOptions {
  subject: string;
  text: string;
  to: string;
}

/**
 * Mail notification interface.
 *
 * `send()` is **best-effort**: it never throws. Failures (network, auth,
 * 5xx, …) are silently swallowed because notifications must not break the
 * processing pipeline. If you need to observe failures, inject a custom
 * MailService implementation that records them.
 */
export interface MailService {
  send(opts: MailOptions): Promise<void>;
}

export interface HttpMailServiceOptions {
  apiUrl: string;
  /** Override axios instance for testing. */
  axiosOverride?: AxiosInstance;
  /**
   * Max time to wait for the mail API (ms).
   *
   * Why this matters: `send()` is the last await of the processing pipeline,
   * and the pipeline runs inside a serial queue. Axios has no default
   * timeout, so an endpoint that accepts the connection but never answers
   * would stall every file behind it, silently and indefinitely.
   */
  timeoutMs?: number;
}

/** Default mail API timeout — long enough for a normal send, short enough to not stall the queue. */
export const DEFAULT_MAIL_TIMEOUT_MS = 15_000;

export class HttpMailService implements MailService {
  private readonly http: AxiosInstance;
  private readonly apiUrl: string;
  private readonly timeoutMs: number;

  constructor(opts: HttpMailServiceOptions) {
    this.apiUrl = opts.apiUrl;
    this.http = opts.axiosOverride ?? axios.create();
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_MAIL_TIMEOUT_MS;
  }

  async send(opts: MailOptions): Promise<void> {
    try {
      await this.http.post(
        this.apiUrl,
        {
          subject: opts.subject,
          text: opts.text,
          to: opts.to,
        },
        { timeout: this.timeoutMs },
      );
    } catch {
      /* best-effort: swallow */
    }
  }
}
