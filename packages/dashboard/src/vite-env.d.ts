/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** `fixtures` serves the sample dataset; anything else talks to control. */
  readonly VITE_DATA?: string;
  /** Control origin when the dashboard is not served by control (default: same origin). */
  readonly VITE_CONTROL_URL?: string;
  /** Fixture replay speed (virtual ms per real ms). */
  readonly VITE_REPLAY_SPEED?: string;
}
