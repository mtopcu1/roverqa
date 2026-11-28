// HTTP handlers for /settings/secrets. Responses are SecretMeta only; no handler ever returns a value.
import type { Handlers } from '../http/app.js';

export const secretHandlers = {
  listSecrets: (ctl) => ctl.secrets.listSecrets(),
  putSecret: (ctl, { params, body }) => ctl.secrets.putSecret(params.name, body),
  deleteSecret: (ctl, { params, query }) => {
    ctl.secrets.deleteSecret(params.name, query.force === 'true');
    return { ok: true };
  },
} satisfies Partial<Handlers>;
