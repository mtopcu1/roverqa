// Brain-facing MCP tools served by `roverqa mcp` to Claude Code.
// Rule: images never reach the brain. Every output here is text/JSON; a test walks these schemas and fails if any
// output contains an ImageRef, Sha256 or blob field.
import { z } from 'zod';
import { id, named, Timestamp } from './common.js';
import { ActVerification, FindingStatus, Severity, SymptomKind } from './model/findings.js';
import { ScreenDescription, ScreenKind } from './model/map.js';
import { ArrivalChecklist, ElementRef, SaidSkipReason } from './model/steering.js';

/** Where the agent is, as the brain sees it: "you're on Tasks › List (known, visited 14×)". */
export const Location = named(
  'Location',
  z.object({
    screen_id: id('screen').nullable(),
    name: z.string().nullable(),
    status: z.enum(['known', 'new', 'uncertain', 'unknown']),
    visits: z.number().int().nonnegative(),
    /** Set when the route predicted a different screen: the action led somewhere unexpected. */
    expected_screen: z.object({ screen_id: id('screen'), name: z.string() }).nullable(),
  }),
);
export type Location = z.infer<typeof Location>;

/** Text the brain gets about the screen. Same fields as the stored description; no pixels. */
export const BrainScreenView = named(
  'BrainScreenView',
  z.object({
    location: Location,
    description: ScreenDescription,
    /** True when the screenshot was identical to the previous one and the description was reused. */
    unchanged: z.boolean(),
    step_seq: z.number().int().positive(),
  }),
);
export type BrainScreenView = z.infer<typeof BrainScreenView>;

const ScreenSummary = z.object({
  screen_id: id('screen'),
  name: z.string(),
  area: z.string(),
  kind: ScreenKind,
  visits: z.number().int().nonnegative(),
  last_seen_at: Timestamp.nullable(),
  has_unseen_scroll: z.boolean(),
  claimed_by_other: z.boolean(),
});

/**
 * The agent's assigned target (spec §21.2): what to do next. The brain executes it (its own judgement on how: values to
 * type, the follow-up the reason names) and says so with the act (`for_assignment`), or skips it with
 * skip_target(reason). `status` new: assigned since the last tool answer; pending: still open.
 */
export const AssignmentView = named(
  'AssignmentView',
  z.object({
    kind: z.enum(['assigned', 'random', 'free']),
    status: z.enum(['new', 'pending']),
    /** The screen of the target as its checker names it: an id of control's own map, or the opaque id of another map. */
    screen_id: z.string().min(1).max(300).nullable(),
    screen_name: z.string().nullable(),
    element: ElementRef.nullable(),
    /** Why this target (the map's reason, follow-ups named), or why there is none (free). */
    reason: z.string(),
  }),
);
export type AssignmentView = z.infer<typeof AssignmentView>;

/** Tool definitions. `input` is a z.object so its `.shape` can be passed to the MCP SDK's registerTool. */
export const MCP_TOOLS = {
  look: {
    description:
      'Describe the current screen (structure, controls, visible anomalies) and tell whether it is a known screen. No action is taken.',
    input: z.object({}),
    output: BrainScreenView,
  },
  act: {
    description:
      'Do ONE interaction plus its immediate follow-up, like a user would ("click Settings", "type hello into the search box and press Enter"). Never chain goals ("open X, then edit Y"): such instructions are rejected; send them as separate act() calls. Include exact text to type. Use {{cred:name}} for credentials. Rover checks whether the action had an effect; "act_failed" means the action did not land, which is not an app bug by itself.',
    input: z.object({
      instruction: z.string().min(1).describe('What to do, in plain language. Include exact text to type.'),
      for_assignment: z
        .boolean()
        .optional()
        .describe(
          'Set true on the act that carries out your assigned target, and make that act touch only the target. Acts without it (the way there) leave the assignment open.',
        ),
    }),
    output: z.object({
      /** `infra_error`: the vision service refused; nothing is known about the app, and the job is ending. */
      status: z.enum(['ok', 'failed', 'partial', 'infra_error']),
      summary: z.string().nullable(),
      error: z.string().nullable(),
      /** Atomic actions Midscene performed, in order ("Tap 'Save'", "Input 'abc' into 'Name'"). */
      actions: z.array(z.string()),
      /** Screens passed through inside a multi-step act (identified from Midscene's plan screenshots). */
      passed_through: z.array(Location),
      screen: BrainScreenView,
      /** Act-outcome check (spec §22). Null when the act was rejected before running. */
      verification: ActVerification.nullable().optional(),
      /** Set when the instruction was rejected (e.g. several goals in one act); nothing was done. */
      rejected: z.string().nullable().optional(),
      /** Arrival checklist (spec §21.6), set when the act arrived on a screen not worked on yet in this session. */
      checklist: ArrivalChecklist.nullable().optional(),
      /** The assigned target after this act: a new one once the last was executed, else the open one. */
      assignment: AssignmentView.nullable().optional(),
      /** Short steering hints for this screen (one line each), e.g. kinds of actions not tried here yet. */
      hints: z.array(z.string()).optional(),
    }),
  },
  scroll: {
    description: 'Scroll the current view like a user would. The screen stays the same map node; scroll coverage is recorded.',
    input: z.object({
      direction: z.enum(['up', 'down', 'left', 'right']),
      amount: z.enum(['page', 'half', 'to_end']).default('page'),
    }),
    output: BrainScreenView,
  },
  route_to: {
    description:
      'Go to a known screen by replaying the known path from memory, without thinking per step. Takes the screen id of your assignment too. Returns "arrived" or where it failed. A known path that fails is itself suspicious.',
    input: z.object({ screen_id: z.string().min(1).max(300) }),
    output: z.object({
      outcome: z.enum(['arrived', 'failed', 'no_path']),
      steps_total: z.number().int().nonnegative(),
      failed_at_step: z.number().int().nonnegative().nullable(),
      screen: BrainScreenView,
    }),
  },
  recall: {
    description:
      'What Rover remembers: known screens (least-visited first), tested flows, open findings and active claims, optionally for one area. Re-query it: other agents update memory during the run.',
    input: z.object({ area: z.string().optional().describe('Area name from the map vocabulary; omit for everything.') }),
    output: z.object({
      screens: z.array(ScreenSummary),
      flows_tested: z.array(z.object({ intent: z.string(), times_covered: z.number().int().nonnegative() })),
      open_findings: z.array(
        z.object({ finding_id: id('finding'), title: z.string(), status: FindingStatus, screen_name: z.string().nullable() }),
      ),
      claimed_areas: z.array(z.object({ area: z.string(), mine: z.boolean() })),
      /** Area vocabulary of the map, so the brain words things the same way. */
      vocabulary: z.array(z.string()),
      suggestions: z.array(z.string()),
    }),
  },
  find_screen: {
    description: 'Find known screens by name or description, e.g. "task edit dialog". Returns the closest matches.',
    input: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(10).default(5) }),
    output: z.object({ matches: z.array(ScreenSummary.extend({ score: z.number() })) }),
  },
  skip_target: {
    description:
      'Skip your assigned target, with the code of the reason and the concrete reason in a sentence (e.g. not_visible, "the Export button is not on the Reports screen"). The skip is logged as you said it and the next target is assigned; the answer has it with the checklist of the screen you are on.',
    input: z.object({
      reason_code: SaidSkipReason.describe(
        'Which kind of reason: no_route (you found no way to its screen), not_visible (you reached the screen and the element is not there), blocked_by_layer (something lies over it), not_a_control (it is not something to act on), needs_data (it needs data you do not have), app_blank (the app shows nothing), other (none of these).',
      ),
      reason: z.string().min(1).describe('One short sentence: the concrete reason this target cannot or should not be done.'),
    }),
    output: z.object({
      assignment: AssignmentView,
      route: z
        .object({
          outcome: z.enum(['arrived', 'failed', 'no_path', 'already_there']),
          steps_total: z.number().int().nonnegative(),
          failed_at_step: z.number().int().nonnegative().nullable(),
        })
        .nullable(),
      screen: BrainScreenView,
      checklist: ArrivalChecklist,
    }),
  },
  checklist: {
    description:
      'The arrival checklist for the current screen: untried elements, untried input classes (empty/long/special/invalid), Escape/Back and double-click. The screen is done when it is empty.',
    input: z.object({}),
    output: ArrivalChecklist,
  },
  report_suspect: {
    description:
      'Report something that looks broken, as a user would see it. Evidence is attached automatically. Rover re-checks it on a fresh app before anything is filed. Keep exploring afterwards.',
    input: z.object({
      title: z.string().min(1).describe('What happens, in the user\'s words, e.g. "Board goes blank when saving with an empty title".'),
      severity: Severity.describe(
        'S1 data loss, crash, security or a core flow impossible; S2 a feature broken; S3 wrong but usable (misleading UI, wrong counter, layout); S4 cosmetic or wording.',
      ),
      expected: z.string().min(1),
      actual: z.string().min(1),
      steps: z.string().min(1).describe('How you got there, as user steps.'),
      symptom_check: z
        .string()
        .min(1)
        .describe(
          'A yes/no question, "yes" = the bug is there. Never use numbers, names or items that only exist in your session (say "the deleted task", not "17 tasks" or "Buy milk"). static: about one screenshot, a relation that is wrong on screen, no history ("Is the upper number in \'Showing X–Y of Z\' larger than Z?"). change: about two screenshots, before and after your last action ("Image 1 is before the delete, image 2 after: is the total task count the same in both?").',
        ),
      symptom_kind: SymptomKind.describe(
        "Always set it. static: the bug is visible in one screenshot (wrong text, contradiction, layout, error). change: the bug is the app's reaction to your last action (a count that did not drop, still signed in after Sign out, a status that did not change).",
      ),
    }),
    output: z.object({
      finding_id: id('finding'),
      status: FindingStatus,
      possible_duplicate: z.object({ finding_id: id('finding'), title: z.string() }).nullable(),
      message: z.string(),
    }),
  },
  claim: {
    description: 'Reserve an area while you explore it so other agents go elsewhere. Soft: others can pass through.',
    input: z.object({ area: z.string().min(1) }),
    output: z.object({
      claim_id: id('claim').nullable(),
      granted: z.boolean(),
      held_by_other: z.boolean(),
      expires_at: Timestamp.nullable(),
    }),
  },
  release_claim: {
    description: 'Release an area you claimed.',
    input: z.object({ claim_id: id('claim') }),
    output: z.object({ released: z.boolean() }),
  },
  done: {
    description: 'Declare the mission finished (mission mode only) with a short summary.',
    input: z.object({ outcome: z.enum(['completed', 'blocked', 'gave_up']), summary: z.string().min(1) }),
    output: z.object({
      acknowledged: z.boolean(),
      /**
       * Not acknowledged in a mission: checks the mission's goal asks for that the session has not done yet. Do them,
       * or call done() again with a summary that says why each could not be done. Missing = none.
       */
      missing_checks: z.array(z.string()).optional(),
    }),
  },
} as const;

export type McpToolName = keyof typeof MCP_TOOLS;
export const MCP_TOOL_NAMES = Object.keys(MCP_TOOLS) as McpToolName[];
export type McpToolInput<N extends McpToolName> = z.infer<(typeof MCP_TOOLS)[N]['input']>;
export type McpToolOutput<N extends McpToolName> = z.infer<(typeof MCP_TOOLS)[N]['output']>;

/** Snapshot injected into the brain's prompt at session start (spec §6.2a). Text only. */
export const SessionBriefing = named(
  'SessionBriefing',
  z.object({
    project_name: z.string(),
    persona_prompt: z.string(),
    mode: z.enum(['mission', 'discovery', 'repro']),
    mission_goal: z.string().nullable(),
    /** Previous session's summary when this is a hand-over after the context cutoff. */
    handover_summary: z.string().nullable(),
    known_screens: z.array(ScreenSummary),
    least_visited: z.array(z.string()),
    flows_tested: z.array(z.string()),
    open_findings: z.array(z.string()),
    known_limits: z.array(z.string()),
    vocabulary: z.array(z.string()),
    /** Credential references the brain may use, e.g. {{cred:demo-user}}. Never values. */
    credential_refs: z.array(z.string()),
    /** Steering brief (spec §21.10), built from memory. Optional so older control versions stay valid. */
    known_areas: z
      .array(
        z.object({
          area: z.string(),
          screens: z.number().int().nonnegative(),
          visits: z.number().int().nonnegative(),
          /** Untried elements and unseen scroll regions left in the area. */
          open_exits: z.number().int().nonnegative(),
        }),
      )
      .optional(),
    /** Where the map is thin: unvisited/seed-only screens, unscrolled regions, areas with many open exits. */
    gaps: z.array(z.string()).optional(),
    /** Suspects already reported (title + screen), so the brain doesn't report duplicates. */
    open_suspects: z.array(z.string()).optional(),
    /** What the other agents of the fleet are on right now. */
    other_agents: z.array(z.object({ agent: z.string(), area: z.string().nullable(), target: z.string().nullable() })).optional(),
    /** Overlay names already in the map (dialogs, menus), for the describe prompt. */
    overlay_vocabulary: z.array(z.string()).optional(),
  }),
);
export type SessionBriefing = z.infer<typeof SessionBriefing>;
