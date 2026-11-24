// HTTP handlers for /settings/secrets. Responses are SecretMeta only; no handler ever returns a value.
import type { ApiBody } from '@roverqa/shared';
import type { Handler } from '../http/app.js';

type PutSecret = ApiBody<'putSecret'>;

export const secretHandlers = {
  listSecrets: ((ctl) => ctl.secrets.listSecrets()) as Handler,
  putSecret: ((ctl, { params, body }) => {
    const b = body as Required<PutSecret>;
    return ctl.secrets.putSecret(params.name!, b);
  }) as Handler,
  deleteSecret: ((ctl, { params, query }) => {
    ctl.secrets.deleteSecret(params.name!, query.force === 'true');
    return { ok: true };
  }) as Handler,
};
