// The dashboard's engine views (docs/reference/engine-contract.md#view-routes): what a session's acts did, a screen's
// elements and its revisits. Control proxies the engine's read routes, only while the engine offers the view; without
// it a list answers empty with `available: false` and why, so the dashboard shows what it had before.
//
// Elements and revisits are keyed by the engine's screen ids, so they are read only for a screen of a snapshot the
// engine sent. This module asks what the engine offers because these routes are not part of a run's checker.
import type {
  ElementDetail,
  EngineCapability,
  Revisit,
  ScreenElements,
  ScreenRevisits,
  SessionEffects,
  ViewUnavailable,
} from '@roverqa/shared';
import { ControlError, notFound } from '../util/errors.js';
import { EngineCallError, type EngineClient } from './client.js';

type ViewClient = Pick<
  EngineClient,
  'enabled' | 'hello' | 'serves' | 'sessionEffects' | 'screenElements' | 'element' | 'screenRevisits' | 'screenRevisit'
>;

export interface EngineViewsDeps {
  engine: ViewClient;
  /** The project whose engine snapshot has the screen; null for a screen of no snapshot. */
  projectOfScreen: (screenId: string) => string | null;
  /** Throws not_found for a screen control's own map does not have either. */
  screenExists: (screenId: string) => void;
}

const empty = (unavailable: Exclude<ViewUnavailable, null>) => ({ available: false, unavailable, items: [] });

export class EngineViews {
  constructor(private readonly d: EngineViewsDeps) {}

  /** What a session's acts did, in seq order. */
  async sessionEffects(projectId: string, sessionId: string): Promise<SessionEffects> {
    const why = await this.unavailable('effects');
    if (why) return empty(why);
    const r = await this.read('read the session effects', () => this.d.engine.sessionEffects(projectId, sessionId));
    return { available: true, unavailable: null, items: [...r.items].sort((a, b) => a.seq - b.seq) };
  }

  async screenElements(screenId: string): Promise<ScreenElements> {
    const projectId = this.d.projectOfScreen(screenId);
    const why = await this.unavailable('elements');
    if (why || !projectId) {
      this.d.screenExists(screenId);
      return empty(why ?? 'not_offered');
    }
    const r = await this.read("read the screen's elements", () => this.d.engine.screenElements(projectId, screenId));
    return { available: true, unavailable: null, items: r.items };
  }

  async element(projectId: string, elementId: string): Promise<ElementDetail> {
    await this.require('elements');
    const r = await this.read('read the element', () => this.d.engine.element(projectId, elementId), ['element', elementId]);
    if (r.project_id !== projectId) throw notFound('element', elementId);
    return r;
  }

  async screenRevisits(screenId: string): Promise<ScreenRevisits> {
    const projectId = this.d.projectOfScreen(screenId);
    const why = await this.unavailable('revisits');
    if (why || !projectId) {
      this.d.screenExists(screenId);
      return empty(why ?? 'not_offered');
    }
    const r = await this.read("read the screen's revisits", () => this.d.engine.screenRevisits(projectId, screenId));
    return { available: true, unavailable: null, items: [...r.items].sort((a, b) => b.at.localeCompare(a.at)) };
  }

  async screenRevisit(screenId: string, revisitId: string): Promise<Revisit> {
    await this.require('revisits');
    const projectId = this.projectOf(screenId);
    const r = await this.read('read the revisit', () => this.d.engine.screenRevisit(projectId, screenId, revisitId), [
      'revisit',
      revisitId,
    ]);
    if (r.screen_id !== screenId) throw notFound('revisit', revisitId);
    return r;
  }

  /** Why the view can't be read now; null when it can. Agrees on a contract first, so a fresh control knows. */
  private async unavailable(capability: EngineCapability): Promise<Exclude<ViewUnavailable, null> | null> {
    const { engine } = this.d;
    if (!engine.enabled) return 'disabled';
    await this.read('agree on a contract', () => engine.hello());
    return engine.serves(capability) ? null : 'not_offered';
  }

  private async require(capability: EngineCapability): Promise<void> {
    const why = await this.unavailable(capability);
    if (why === 'disabled') throw new ControlError('unavailable', 'no engine is enabled');
    if (why) throw new ControlError('unavailable', `the engine does not serve ${capability}`);
  }

  private projectOf(screenId: string): string {
    const projectId = this.d.projectOfScreen(screenId);
    if (!projectId) throw notFound('screen', screenId);
    return projectId;
  }

  /** One engine call; its not_found is the API's, every other failure says the engine couldn't answer. */
  private async read<T>(what: string, call: () => Promise<T>, missing?: [string, string]): Promise<T> {
    try {
      return await call();
    } catch (e) {
      if (!(e instanceof EngineCallError)) throw e;
      if (missing && e.code === 'not_found') throw notFound(missing[0], missing[1]);
      throw new ControlError('unavailable', `the engine could not ${what}: ${e.message}`);
    }
  }
}
