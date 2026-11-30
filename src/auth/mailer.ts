import type { FastifyBaseLogger } from 'fastify';

// How verification emails are "sent". The brief allows printing the link to
// the server log, so that's the default. A real deployment would swap in an
// implementation that calls an email service; nothing else would change.
export interface Mailer {
  sendVerificationEmail(to: string, link: string, log: FastifyBaseLogger): Promise<void>;
}

export const logMailer: Mailer = {
  async sendVerificationEmail(to, link, log) {
    log.info({ to, verification_link: link }, `Verify ${to} by opening: ${link}`);
  },
};
