export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** Stand-in for an SMTP relay: keeps sent mail in memory. */
export class Mailer {
  outbox: Mail[] = [];
  private latencyMs: number;

  constructor(latencyMs = 4000) {
    this.latencyMs = latencyMs;
  }

  async send(mail: Mail): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    this.outbox.push(mail);
  }
}
