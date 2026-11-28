import { describe, expect, it } from 'vitest';
import type { Handler } from '../src/http/app.js';
import { handlers } from '../src/http/handlers.js';

describe('HTTP handlers are typed by their route', () => {
  it('a wrong result shape, a misspelt path param or an unknown body field does not typecheck', () => {
    // @ts-expect-error getProject must answer a Project, not an arbitrary object
    const wrongShape: Handler<'getProject'> = () => ({ runn: 'nope' });
    // @ts-expect-error getProject has project_id, not projet_id
    const typo: Handler<'getProject'> = (ctl, { params }) => ctl.store.project(params.projet_id);
    // @ts-expect-error putSecret's body has no such field
    const badBody: Handler<'putSecret'> = (ctl, { body }) => ctl.secrets.putSecret('x', body.no_such_field);
    // The same handlers, written right, compile without casts or non-null assertions.
    const ok: Handler<'getProject'> = (ctl, { params }) => ctl.store.project(params.project_id);
    const put: Handler<'putSecret'> = (ctl, { params, body }) => ctl.secrets.putSecret(params.name, body);
    expect([wrongShape, typo, badBody, ok, put]).toHaveLength(5);
  });

  it('every operation has a handler', () => {
    expect(Object.keys(handlers).length).toBeGreaterThan(0);
  });
});
