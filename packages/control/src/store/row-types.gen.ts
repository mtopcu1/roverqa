// Generated from migrations/*.sql by `pnpm --filter @roverqa/control gen:rows` (src/store/row-schema.ts). Do not edit.
// One interface per table: the row as better-sqlite3 returns it (JSON columns are strings, booleans 0/1).

export interface TableRows {
  account_limit_samples: {
    id: string;
    at: string;
    source: string;
    five_hour_pct: number | null;
    seven_day_pct: number | null;
    five_hour_resets_at: string | null;
    seven_day_resets_at: string | null;
  };
  admin: {
    id: number;
    password_hash: string;
    created_at: string;
  };
  admin_sessions: {
    id: string;
    expires_at: string;
  };
  agent_outbox: {
    agent_id: string;
    seq: number;
    type: string;
    message_json: string;
    created_at: string;
    acked_at: string | null;
  };
  agents: {
    id: string;
    name: string;
    platform: string;
    version: string;
    status: string;
    current_job_id: string | null;
    token_id: string | null;
    last_heartbeat_at: string | null;
    resume_token: string | null;
    last_agent_seq: number;
    last_control_seq: number;
    acked_control_seq: number;
    created_at: string;
    host_id: string | null;
  };
  api_tokens: {
    id: string;
    name: string;
    scope: string;
    token_hash: string;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
  };
  blobs: {
    sha256: string;
    mime: string;
    bytes: number;
    width: number | null;
    height: number | null;
    created_at: string;
  };
  claims: {
    id: string;
    project_id: string;
    job_id: string;
    agent_id: string;
    area: string;
    screen_ids_json: string;
    created_at: string;
    expires_at: string;
    released_at: string | null;
    screen_id: string | null;
    element_key: string | null;
  };
  corrections: {
    id: string;
    project_id: string;
    kind: string;
    change_json: string;
    created_at: string;
    created_by: string;
    undone_at: string | null;
    after_observation_rowid: number;
  };
  dead_frames: {
    agent_id: string;
    seq: number;
    type: string;
    job_id: string | null;
    frame_json: string;
    error: string;
    failures: number;
    first_failed_at: string;
    last_failed_at: string;
    parked_at: string | null;
  };
  derivations: {
    id: string;
    project_id: string;
    reason: string;
    matcher_version: string;
    embedder_model: string;
    match_threshold: number;
    started_at: string;
    finished_at: string | null;
    map_version: number;
  };
  edge_breaks: {
    id: string;
    project_id: string;
    job_id: string;
    session_id: string;
    step_id: string;
    transition_id: string;
    expected_screen_id: string;
    actual_screen_id: string | null;
    observation_id: string | null;
    at: string;
    via_step_id: string | null;
  };
  element_outcomes: {
    id: string;
    project_id: string;
    job_id: string;
    session_id: string;
    step_id: string | null;
    observation_id: string;
    to_observation_id: string | null;
    element_key: string;
    label: string;
    type: string;
    region: string | null;
    probe: string;
    outcome: string;
    confidence_after: string | null;
    at: string;
  };
  engine_fact_outbox: {
    fact_id: string;
    project_id: string;
    stream: string;
    seq: number;
    fact_json: string;
    received_at: string;
    failures: number;
    last_error: string | null;
  };
  engine_fact_refs: {
    fact_id: string;
    project_id: string;
    job_id: string;
    session_id: string | null;
    step_id: string | null;
    received_at: string;
  };
  engine_lead_cursors: {
    project_id: string;
    cursor: string | null;
    polled_at: string;
  };
  engine_leads: {
    lead_id: string;
    project_id: string;
    status: string;
    finding_id: string | null;
    lead_json: string;
    raised_at: string;
    pulled_at: string;
    updated_at: string;
    note: string | null;
  };
  engine_map_state: {
    project_id: string;
    map_version: number;
    state_json: string;
    fetched_at: string;
  };
  engine_screen_ids: {
    observation_id: string;
    project_id: string;
    screen_id: string;
    recorded_at: string;
  };
  engine_screens: {
    id: string;
    project_id: string;
    name: string;
    key_area: string;
    key_kind: string;
    key_overlay: string | null;
    seed_only: number;
  };
  engine_verifications: {
    finding_id: string;
    project_id: string;
    state: string;
    plan_id: string | null;
    plan_json: string | null;
    report_json: string | null;
    error: string | null;
    created_at: string;
    updated_at: string;
  };
  engine_verify_attempts: {
    job_id: string;
    attempt_index: number;
    plan_id: string;
    attempt_json: string;
    sent: number;
    received_at: string;
  };
  engine_verify_jobs: {
    job_id: string;
    finding_id: string;
    plan_id: string;
    strategy: number;
    job_end: string | null;
    handled: number;
    created_at: string;
  };
  finding_events: {
    id: number;
    finding_id: string;
    at: string;
    from_status: string | null;
    to_status: string;
    actor: string;
    note: string | null;
  };
  findings: {
    rowid: number;
    id: string;
    project_id: string;
    status: string;
    title: string;
    severity: string;
    expected: string;
    actual: string;
    reported_steps: string;
    symptom_check: string;
    screen_id: string | null;
    reported_step_id: string;
    reported_session_id: string;
    reported_at: string;
    dedupe_key: string;
    duplicate_of: string | null;
    evidence_json: string;
    repro_path_json: string;
    issue_json: string | null;
    updated_at: string;
    gate_json: string | null;
    occurrences: number;
    repro_rounds: number;
    repro_analysis_json: string | null;
    inconclusive_reason: string | null;
    priority: number;
    kind: string;
    timing_json: string | null;
    symptom_kind: string | null;
    sightings_json: string | null;
    path_source: string | null;
    unmerged_from_json: string | null;
    pending_verdict_json: string | null;
  };
  flows: {
    rowid: number;
    id: string;
    project_id: string;
    intent: string;
    screen_ids_json: string;
    action_kinds_json: string;
    times_covered: number;
    last_covered_at: string | null;
    session_ids_json: string;
    derivation_id: string;
  };
  host_slots: {
    job_id: string;
    host_id: string;
    agent_id: string;
    token_id: string;
    container_id: string | null;
    state: string;
    created_at: string;
    ended_at: string | null;
  };
  hosts: {
    id: string;
    name: string;
    platform: string;
    max_agents: number;
    draining: number;
    agent_image: string | null;
    join_token_hash: string | null;
    join_expires_at: string | null;
    credential_hash: string | null;
    version: string | null;
    hostname: string | null;
    last_seen_at: string | null;
    resources_json: string | null;
    docker_json: string | null;
    doctor_json: string | null;
    update_json: string | null;
    created_at: string;
    enrolled_at: string | null;
    revoked_at: string | null;
  };
  job_executor_losses: {
    id: number;
    job_id: string;
    agent_id: string;
    reason: string;
    at: string;
  };
  job_rejections: {
    job_id: string;
    agent_id: string;
    reason: string;
    at: string;
  };
  jobs: {
    id: string;
    project_id: string;
    run_id: string | null;
    kind: string;
    persona_id: string;
    mode_json: string | null;
    finding_id: string | null;
    agent_id: string | null;
    status: string;
    created_at: string;
    started_at: string | null;
    ended_at: string | null;
    outcome_summary: string | null;
    app_instance_json: string | null;
    priority: number;
    stop_requested_at: string | null;
    output_tail: string | null;
  };
  observation_hints: {
    observation_id: string;
    predicted_anchor_observation_id: string | null;
    grey_choice: string | null;
    grey_choice_anchor_observation_id: string | null;
    resolved_at: string | null;
  };
  observation_visuals: {
    observation_id: string;
    version: number;
    signature: Buffer | null;
  };
  observations: {
    rowid: number;
    id: string;
    project_id: string;
    session_id: string;
    step_id: string;
    source: string;
    substep_index: number | null;
    captured_at: string;
    image_json: string;
    phash: string;
    description_from: string | null;
    description_json: string;
    key_area: string;
    key_kind: string;
    key_overlay: string | null;
    canonical_text: string;
    embedding_model: string | null;
    scroll_json: string;
    build_id: string | null;
    key_version: number;
  };
  pair_resolutions: {
    observation_id: string;
    project_id: string;
    same: number;
    correction_id: string | null;
    resolved_at: string;
  };
  picks: {
    id: string;
    project_id: string;
    run_id: string | null;
    job_id: string;
    shortlist_id: string | null;
    kind: string;
    target_id: string | null;
    screen_id: string | null;
    area: string | null;
    element_key: string | null;
    description: string | null;
    why: string;
    claim_id: string | null;
    created_at: string;
  };
  projects: {
    id: string;
    name: string;
    config_json: string;
    created_at: string;
  };
  repro_attempts: {
    id: string;
    finding_id: string;
    job_id: string;
    started_at: string;
    ended_at: string | null;
    outcome: string | null;
    failed_at_step: number | null;
    vision_check_json: string | null;
    attempt_index: number | null;
    mode: string | null;
    note: string | null;
    purpose: string;
    reason: string | null;
    response_json: string | null;
  };
  repro_layer_jobs: {
    job_id: string;
    finding_id: string;
    kind: string;
    layer: string;
    hypothesis_id: string | null;
    request_json: string | null;
    done: number;
    created_at: string;
  };
  run_metrics: {
    run_id: string;
    project_id: string;
    run_created_at: string;
    computed_at: string;
    final: number;
    metrics_json: string;
    inputs_mark: string | null;
  };
  runs: {
    id: string;
    project_id: string;
    status: string;
    fleet_json: string;
    build_id: string | null;
    changelog: string | null;
    created_at: string;
    started_at: string | null;
    ended_at: string | null;
    end_reason: string | null;
    report_json: string | null;
    file_issues: number | null;
    stop_reason: string | null;
  };
  schema_migrations: {
    name: string;
    applied_at: string;
  };
  screen_canonicals: {
    observation_id: string;
    screen_id: string;
    derivation_id: string;
  };
  screen_id_aliases: {
    old_id: string;
    project_id: string;
    via_observation_id: string;
  };
  screen_members: {
    observation_id: string;
    screen_id: string;
    method: string;
    similarity: number | null;
    derivation_id: string;
  };
  screens: {
    id: string;
    project_id: string;
    name: string;
    name_source: string;
    key_area: string;
    key_kind: string;
    key_overlay: string | null;
    canonical_observation_id: string | null;
    canonical_text: string;
    thumbnail_json: string | null;
    visit_count: number;
    observation_count: number;
    first_seen_at: string | null;
    last_seen_at: string | null;
    regions_seen_json: string;
    has_unseen_scroll: number;
    seed_only: number;
    changed_in_build: string | null;
    derivation_id: string;
  };
  secrets: {
    project_id: string | null;
    name: string;
    kind: string;
    ciphertext: Buffer | null;
    nonce: Buffer | null;
    description: string;
    mask_in_screenshots: number;
    updated_at: string | null;
    secret_kind: string;
    label: string | null;
    hint: string;
    created_at: string | null;
    expires_at: string | null;
  };
  sessions: {
    id: string;
    job_id: string;
    agent_id: string;
    idx: number;
    claude_session_id: string | null;
    environment_json: string;
    started_at: string;
    ended_at: string | null;
    end_reason: string | null;
    continuations: number;
    peak_context_tokens: number;
    started_fresh: number | null;
    app_reset_at: string | null;
    app_instance_id: string | null;
  };
  settings: {
    key: string;
    value_json: string;
    updated_at: string;
  };
  shortlists: {
    id: string;
    project_id: string;
    job_id: string;
    screen_id: string | null;
    created_at: string;
    targets_json: string;
    brake_area: string | null;
    brake_share: number | null;
    random_share: number;
  };
  step_edges: {
    step_id: string;
    project_id: string;
    session_id: string;
    from_screen_id: string;
    to_screen_id: string;
    action: string;
    action_kind: string;
    started_at: string;
    replay_json: string;
    path_json: string;
    derivation_id: string;
  };
  steps: {
    id: string;
    project_id: string;
    run_id: string | null;
    job_id: string;
    session_id: string;
    seq: number;
    tool: string;
    instruction: string | null;
    brain_thought: string | null;
    started_at: string;
    ended_at: string;
    timings_json: string;
    substeps_json: string;
    screenshot_before_json: string | null;
    screenshot_after_json: string;
    observation_ids_json: string;
    screen_at_capture_json: string;
    result_status: string;
    result_json: string;
    vision_tokens_json: string;
  };
  text_embeddings: {
    model: string;
    text: string;
    embedding: Buffer;
  };
  transitions: {
    id: string;
    project_id: string;
    from_screen_id: string;
    to_screen_id: string;
    action: string;
    action_kind: string;
    replay_json: string;
    traversals: number;
    outcome_count: number;
    nondeterministic: number;
    first_step_id: string;
    last_step_id: string;
    last_seen_at: string;
    derivation_id: string;
  };
  uncertain_pairs: {
    id: string;
    project_id: string;
    observation_id: string;
    candidate_screen_id: string;
    assigned_screen_id: string;
    similarity: number;
    grey_zone_choice: string;
    status: string;
    resolution_correction_id: string | null;
    created_at: string;
    derivation_id: string;
  };
  usage_cap_events: {
    id: string;
    cap: string;
    scope: string;
    run_id: string | null;
    value: number;
    limit_value: number;
    action: string;
    reason: string;
    at: string;
    cleared_at: string | null;
  };
  usage_records: {
    id: string;
    project_id: string | null;
    at: string;
    source: string;
    purpose: string;
    model: string;
    agent_id: string | null;
    job_id: string | null;
    session_id: string | null;
    persona_id: string | null;
    step_id: string | null;
    vision_endpoint_id: string | null;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    image_count: number;
    duration_ms: number;
    cost_usd: number | null;
  };
}

/** The row type of `table`. */
export type RowOf<T extends keyof TableRows> = TableRows[T];
